import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
// @ts-ignore - mp4box@0.5.2 没有类型定义
import * as MP4Box from 'mp4box';
import { EventEmitter } from 'events';
import { logger } from '../utils/Logger';
import { ProjectUtils } from '../utils/ProjectUtils';
import { ConversionConfigService } from '../services/ConversionConfigService';
import { parseFontCmap } from '../utils/fontCmapParser';
import { CharsetProcessor } from '../../tools/font-converter/src/charset-processor';
import { CharsetSourceResolver } from '../utils/CharsetSourceResolver';
import { findUnusedAssets, formatBytes } from './unusedAssets';
import { ResourceGroupService } from '../services/ResourceGroupService';

/**
 * 资源管理器 - 处理资源文件的扫描、添加、删除等操作
 */
export class AssetManager extends EventEmitter {
    private readonly _panel: vscode.WebviewPanel;
    private readonly _extensionUri: vscode.Uri | undefined;
    private _assetsWatcher: vscode.FileSystemWatcher | undefined;
    private _watchedAssetsDir: string | undefined;
    private _refreshDebounceTimer: NodeJS.Timeout | undefined;
    private _currentFilePath: string | undefined;
    // 监听 VS Code 侧的文件重命名（例如资源管理器 F2、拖拽移动），
    // 使 assets/ 目录下的重命名也能同步 conversion.json / alwaysConvert / HML 引用。
    private _renameListener: vscode.Disposable | undefined;

    // Remember last used directory for file open dialogs
    private static _lastImagePickerDir: string | undefined;

    /** 内置 3D 示例：资源目录、文件清单和默认模型文件 */
    private static readonly BUILTIN_3D_SAMPLES: Record<string, { dir: string; files: string[]; model: string }> = {
        fox: {
            dir: 'fox',
            model: 'Fox.gltf',
            files: ['Fox.gltf', 'Fox.bin', 'Texture.png', 'THIRD_PARTY_NOTICES.txt'],
        },
        box_textured: {
            dir: 'box_textured',
            model: 'BoxTextured.gltf',
            files: ['BoxTextured.gltf', 'BoxTextured.bin', 'CesiumLogoFlat.png', 'THIRD_PARTY_NOTICES.txt'],
        },
    };

    constructor(panel: vscode.WebviewPanel, extensionUri?: vscode.Uri) {
        super();
        this._panel = panel;
        this._extensionUri = extensionUri;
        this.setupWorkspaceRenameListener();
    }

    /**
     * Dispose file watcher resources
     */
    public dispose(): void {
        this._assetsWatcher?.dispose();
        this._assetsWatcher = undefined;
        this._renameListener?.dispose();
        this._renameListener = undefined;
        if (this._refreshDebounceTimer) {
            clearTimeout(this._refreshDebounceTimer);
            this._refreshDebounceTimer = undefined;
        }
    }

    /**
     * Get default URI for file open dialog (last used dir > assets dir > undefined)
     */
    private getDefaultDialogUri(currentFilePath: string | undefined): vscode.Uri | undefined {
        if (AssetManager._lastImagePickerDir && fs.existsSync(AssetManager._lastImagePickerDir)) {
            return vscode.Uri.file(AssetManager._lastImagePickerDir);
        }
        if (currentFilePath) {
            const projectRoot = ProjectUtils.findProjectRoot(currentFilePath);
            if (projectRoot) {
                const assetsDir = path.join(projectRoot, 'assets');
                if (fs.existsSync(assetsDir)) {
                    return vscode.Uri.file(assetsDir);
                }
            }
        }
        return undefined;
    }

    /**
     * Remember selected file/folder path for next dialog
     */
    private static rememberPath(selectedPath: string, isFolder: boolean): void {
        AssetManager._lastImagePickerDir = isFolder ? selectedPath : path.dirname(selectedPath);
    }

    /**
     * Setup FileSystemWatcher on assets directory
     */
    private setupAssetsWatcher(assetsDir: string): void {
        // Already watching the same directory
        if (this._watchedAssetsDir === assetsDir && this._assetsWatcher) {
            return;
        }

        // Dispose old watcher
        this._assetsWatcher?.dispose();

        const pattern = new vscode.RelativePattern(assetsDir, '**/*');
        this._assetsWatcher = vscode.workspace.createFileSystemWatcher(pattern);
        this._watchedAssetsDir = assetsDir;

        const debouncedRefresh = () => {
            if (this._refreshDebounceTimer) {
                clearTimeout(this._refreshDebounceTimer);
            }
            this._refreshDebounceTimer = setTimeout(() => {
                this.handleLoadAssets(this._currentFilePath);
            }, 500);
        };

        this._assetsWatcher.onDidCreate(debouncedRefresh);
        this._assetsWatcher.onDidDelete(debouncedRefresh);
        this._assetsWatcher.onDidChange(debouncedRefresh);
    }

    /**
     * 监听 VS Code 工作区内的文件重命名（例如资源管理器 F2、拖拽移动）。
     * 当被重命名的文件/目录位于当前项目的 assets/ 目录下，且新旧路径仍在同一 assets 目录内时，
     * 复用面板重命名的同步链路：更新 HML 引用、conversion.json 的 items 与 alwaysConvert。
     * 跨目录移动（源或目标不在同一 assets/ 下）不做同步，避免误伤。
     */
    private setupWorkspaceRenameListener(): void {
        if (this._renameListener) {
            return;
        }
        this._renameListener = vscode.workspace.onDidRenameFiles(async (event) => {
            try {
                if (!this._currentFilePath) {
                    return;
                }
                const projectRoot = ProjectUtils.findProjectRoot(this._currentFilePath);
                if (!projectRoot) {
                    return;
                }
                const assetsDir = path.join(projectRoot, 'assets');
                const assetsDirNorm = path.resolve(assetsDir);

                const isUnderAssets = (p: string): boolean => {
                    const rel = path.relative(assetsDirNorm, path.resolve(p));
                    return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
                };

                let anySynced = false;
                for (const { oldUri, newUri } of event.files) {
                    const oldFs = oldUri.fsPath;
                    const newFs = newUri.fsPath;
                    if (!isUnderAssets(oldFs) || !isUnderAssets(newFs)) {
                        continue;
                    }
                    // 仅当两侧都在同一 assets 目录内时才处理
                    const oldRel = path.relative(assetsDirNorm, path.resolve(oldFs)).replace(/\\/g, '/');
                    const newRel = path.relative(assetsDirNorm, path.resolve(newFs)).replace(/\\/g, '/');
                    if (!oldRel || !newRel) {
                        continue;
                    }
                    // 新路径此刻已落地磁盘，可用于判定是文件夹还是文件
                    let isFolder = false;
                    try {
                        isFolder = fs.existsSync(newFs) && fs.statSync(newFs).isDirectory();
                    } catch { /* ignore */ }

                    await this.updateAssetReferencesInHml(projectRoot, oldRel, newRel, isFolder);
                    this.updateAlwaysConvertPath(projectRoot, oldRel, newRel, isFolder);
                    this.updateConversionConfigPath(projectRoot, oldRel, newRel, isFolder);
                    anySynced = true;
                    logger.info(`[AssetManager] 已同步工作区重命名: ${oldRel} -> ${newRel}${isFolder ? ' (folder)' : ''}`);
                }

                if (anySynced) {
                    // 刷新资源列表 UI
                    this.handleLoadAssets(this._currentFilePath);
                }
            } catch (error) {
                logger.error(`[AssetManager] 处理工作区重命名失败: ${error}`);
            }
        });
    }

    /**
     * 加载资源文件列表
     */
    public async handleLoadAssets(currentFilePath: string | undefined): Promise<void> {
        try {
            if (!currentFilePath) {
                return;
            }

            this._currentFilePath = currentFilePath;

            const projectRoot = ProjectUtils.findProjectRoot(currentFilePath);
            if (!projectRoot) {
                logger.warn('[Assets] 未找到项目根目录');
                return;
            }

            const assetsDir = ProjectUtils.getAssetsDir(projectRoot);
            
            // 确保assets目录存在
            if (!fs.existsSync(assetsDir)) {
                fs.mkdirSync(assetsDir, { recursive: true });
            }

            // 确保 user/ 子目录存在
            const userSubDir = path.join(assetsDir, 'user');
            if (!fs.existsSync(userSubDir)) {
                fs.mkdirSync(userSubDir, { recursive: true });
            }

            // Setup file watcher on assets directory
            this.setupAssetsWatcher(assetsDir);

            // 资源分组（project.json 声明）：顶层目录名 → 烧录地址，供面板打标
            const groups = new Map<string, string>();
            for (const g of ResourceGroupService.listGroups(projectRoot)) {
                if (g && g.name) {
                    groups.set(g.name, g.baseAddr || '');
                }
            }

            // 递归扫描assets目录
            const assets = this.scanAssetsDirectory(assetsDir, assetsDir, false, groups);

            // 加载转换配置：把各分组的 items 也合并进来，
            // 面板用「相对 assets/ 的完整路径」作 key（如 ota/bg.png）
            const configService = ConversionConfigService.getInstance();
            const baseConfig = configService.loadConfig(projectRoot);
            const mergedItems = { ...baseConfig.items };
            for (const root of configService.listAssetRoots(projectRoot)) {
                if (!root.isGroup) {
                    continue;
                }
                for (const [key, value] of Object.entries(configService.loadConfigForRoot(root.dir).items || {})) {
                    const flatKey = key.startsWith(`${root.id}/`) ? key : `${root.id}/${key}`;
                    mergedItems[flatKey] = value;
                }
            }
            const conversionConfig = { ...baseConfig, items: mergedItems };

            // 发送资源列表到webview
            this._panel.webview.postMessage({
                command: 'assetsLoaded',
                assets
            });

            // 发送转换配置到webview
            this._panel.webview.postMessage({
                command: 'conversionConfigLoaded',
                config: conversionConfig
            });

            // 从 conversion.json 读取 alwaysConvert 配置并发送到webview
            this._panel.webview.postMessage({
                command: 'alwaysConvertUpdated',
                alwaysConvert: conversionConfig.alwaysConvert || { images: [], videos: [], models: [], fonts: [] }
            });

            // 发送灵活打包模式状态到webview
            this._panel.webview.postMessage({
                command: 'smartPackingUpdated',
                smartPacking: conversionConfig.smartPacking === true
            });
        } catch (error) {
            logger.error(`加载资源列表失败: ${error}`);
        }
    }

    /**
     * 递归扫描资源目录
     * @param isUserSubtree 是否在 user/ 子目录内（user 目录下的资源不需要转换）
     */
    private scanAssetsDirectory(
        dirPath: string,
        rootPath: string,
        isUserSubtree: boolean = false,
        groups?: Map<string, string>
    ): any[] {
        const assets: any[] = [];
        const files = fs.readdirSync(dirPath);

        for (const file of files) {
            const filePath = path.join(dirPath, file);
            const stats = fs.statSync(filePath);
            const relativePath = path.relative(rootPath, filePath).replace(/\\/g, '/');

            // 判断是否在 user/ 子树中
            const isUser = isUserSubtree || relativePath === 'user' || relativePath.startsWith('user/');

            if (stats.isDirectory()) {
                // 递归扫描子目录
                const children = this.scanAssetsDirectory(filePath, rootPath, isUser, groups);
                // 显示所有目录（含空目录）：空文件夹是用户显式创建的合法资源节点，
                // 之前仅显示非空目录 + user/ 特例，会导致新建的空文件夹在面板上"不刷新"。
                const webviewUri = this._panel.webview.asWebviewUri(vscode.Uri.file(filePath));
                // 只有 assets/ 顶层目录才可能是分组（分组不允许嵌套）
                const groupAddr = !relativePath.includes('/') ? groups?.get(file) : undefined;
                assets.push({
                    name: file,
                    path: webviewUri.toString(),
                    relativePath: relativePath,
                    type: 'folder',
                    size: 0,
                    children,
                    ...(isUser && { isUserAsset: true }),
                    ...(groupAddr && { isResourceGroup: true, groupBaseAddr: groupAddr }),
                });
            } else if (stats.isFile()) {
                const ext = path.extname(file).toLowerCase();
                const imageExts = ['.png', '.jpg', '.jpeg', '.gif', '.bmp', '.webp'];
                const svgExts = ['.svg'];
                const videoExts = ['.mp4', '.avi', '.mov', '.mkv', '.webm'];
                const modelExts = ['.gltf', '.glb', '.obj'];
                const modelDepExts = ['.mtl', '.bin'];  // 3D 模型依赖文件（不显示在资源栏）
                const fontExts = ['.ttf', '.otf', '.woff', '.woff2'];
                const glassExts = ['.glass'];  // 玻璃效果文件
                const lottieExts = ['.json', '.lottie']; // Lottie 动画文件
                const trmapExts = ['.trmap']; // 纹理映射文件
                
                // 跳过 3D 模型依赖文件，不显示在资源栏（user 目录除外）
                if (!isUser && modelDepExts.includes(ext)) {
                    continue;
                }
                
                let assetType: string | null = null;
                if (imageExts.includes(ext)) {
                    assetType = 'image';
                } else if (svgExts.includes(ext)) {
                    assetType = 'svg';
                } else if (videoExts.includes(ext)) {
                    assetType = 'video';
                } else if (modelExts.includes(ext)) {
                    assetType = 'model3d';
                } else if (fontExts.includes(ext)) {
                    assetType = 'font';
                } else if (glassExts.includes(ext)) {
                    assetType = 'glass';
                } else if (lottieExts.includes(ext)) {
                    // 简单的区分：如果是 .json，我们假设它是 lottie 动画
                    // 但要排除 project.json 等非资源文件
                    // 如果扩展名已经是 .lottie，直接通过
                    if (ext === '.lottie') {
                        assetType = 'lottie';
                    } else if (file !== 'project.json' && file !== 'package.json' && file !== 'tsconfig.json' && file !== 'conversion.json') {
                        // 对于 .json 文件，虽然前端做了重命名，但如果是手动复制进来的，仍然需要支持
                        // 但为了避免混淆，建议前端上传时已经改名为 .lottie
                        assetType = 'lottie';
                    }
                } else if (trmapExts.includes(ext)) {
                    assetType = 'trmap';
                }
                
                if (assetType) {
                    const webviewUri = this._panel.webview.asWebviewUri(vscode.Uri.file(filePath));
                    assets.push({
                        name: file,
                        path: webviewUri.toString(),
                        relativePath: relativePath,
                        type: assetType,
                        size: stats.size,
                        ...(isUser && { isUserAsset: true })
                    });
                } else if (isUser) {
                    // user 目录下，未识别类型的文件也一并显示（raw 类型）
                    const webviewUri = this._panel.webview.asWebviewUri(vscode.Uri.file(filePath));
                    assets.push({
                        name: file,
                        path: webviewUri.toString(),
                        relativePath: relativePath,
                        type: 'raw',
                        size: stats.size,
                        isUserAsset: true
                    });
                }
            }
        }
        
        return assets;
    }

    /**
     * 获取所有字体文件列表
     */
    public async handleGetFontFiles(currentFilePath: string | undefined): Promise<void> {
        try {
            if (!currentFilePath) {
                return;
            }

            const projectRoot = ProjectUtils.findProjectRoot(currentFilePath);
            if (!projectRoot) {
                return;
            }

            const assetsDir = ProjectUtils.getAssetsDir(projectRoot);
            const fontExts = ['.ttf', '.otf', '.woff', '.woff2'];
            const fonts: string[] = [];

            // 递归扫描字体文件
            const scanFonts = (dirPath: string, relativePath: string) => {
                if (!fs.existsSync(dirPath)) return;
                const files = fs.readdirSync(dirPath);
                for (const file of files) {
                    const filePath = path.join(dirPath, file);
                    const stats = fs.statSync(filePath);
                    if (stats.isDirectory()) {
                        scanFonts(filePath, relativePath ? `${relativePath}/${file}` : file);
                    } else {
                        const ext = path.extname(file).toLowerCase();
                        if (fontExts.includes(ext)) {
                            // 返回VFS路径格式
                            const vfsPath = relativePath ? `/${relativePath}/${file}` : `/${file}`;
                            fonts.push(vfsPath);
                        }
                    }
                }
            };

            scanFonts(assetsDir, '');

            this._panel.webview.postMessage({
                command: 'fontFilesLoaded',
                fonts
            });
        } catch (error) {
            logger.error(`获取字体文件列表失败: ${error}`);
        }
    }

    /**
     * 删除资源文件或文件夹
     */
    public async handleDeleteAsset(assetPath: string, currentFilePath: string | undefined): Promise<void> {
        try {
            logger.info(`[删除资源] 收到删除请求: ${assetPath}`);
            
            if (!currentFilePath) {
                logger.error('[删除资源] 文件路径未初始化');
                return;
            }
            
            // 构建完整的文件路径
            const projectRoot = ProjectUtils.findProjectRoot(currentFilePath);
            if (!projectRoot) {
                logger.error('[删除资源] 无法找到项目根目录');
                return;
            }
            
            const assetsDir = path.join(projectRoot, 'assets');
            const filePath = ProjectUtils.resolveInside(assetsDir, assetPath);
            if (!filePath) {
                logger.warn(`[删除资源] 拒绝越界路径: ${assetPath}`);
                return;
            }

            logger.info(`[删除资源] 完整路径: ${filePath}`);
            
            if (fs.existsSync(filePath)) {
                const stats = fs.statSync(filePath);
                
                if (stats.isDirectory()) {
                    // 删除文件夹
                    logger.info(`[删除资源] 删除文件夹: ${filePath}`);
                    fs.rmSync(filePath, { recursive: true, force: true });
                    
                    // 清理 conversion.json 中该文件夹及其子项的配置
                    this.removeConversionConfig(projectRoot, assetPath, true);
                    
                    vscode.window.showInformationMessage(vscode.l10n.t('Folder deleted'));
                } else {
                    const relativePath = `assets/${assetPath}`;
                    const ext = path.extname(filePath).toLowerCase();
                    
                    // 检查是否是 3D 模型文件
                    const is3DModel = ['.obj', '.gltf', '.glb'].includes(ext);
                    
                    if (is3DModel) {
                        // 删除 3D 模型及其配套文件
                        await this.delete3DModelWithDependencies(filePath, path.basename(filePath), assetsDir);
                    } else {
                        // 普通文件直接删除
                        logger.info(`[删除资源] 删除文件: ${filePath}, 相对路径: ${relativePath}`);
                        fs.unlinkSync(filePath);

                        // 通知前端清除该资源的 URI 缓存，使引用该资源的组件显示占位符
                        this._panel.webview.postMessage({
                            command: 'assetDeleted',
                            assetPath: relativePath
                        });
                    }
                    
                    // 清理 conversion.json 中该文件的配置
                    this.removeConversionConfig(projectRoot, assetPath, false);
                    
                    vscode.window.showInformationMessage(vscode.l10n.t('Asset file deleted'));
                }
                
                // 重新加载资源列表
                this.handleLoadAssets(currentFilePath);
            } else {
                logger.warn(`[删除资源] 文件不存在: ${filePath}`);
                vscode.window.showErrorMessage(vscode.l10n.t('Asset file does not exist'));
            }
        } catch (error) {
            logger.error(`删除资源文件失败: ${error}`);
            vscode.window.showErrorMessage(vscode.l10n.t('Failed to delete asset file'));
        }
    }

    /**
     * 检测未被 HML / C 源码引用、也未标记强制转换的资源，结果发给 webview
     */
    public handleFindUnusedAssets(currentFilePath: string | undefined): void {
        const projectRoot = currentFilePath ? ProjectUtils.findProjectRoot(currentFilePath) : undefined;
        if (!projectRoot) {
            return;
        }
        try {
            const result = findUnusedAssets(projectRoot);
            this._panel.webview.postMessage({
                command: 'unusedAssetsFound',
                paths: result.files.map(f => f.path),
                totalSize: result.totalSize
            });
        } catch (error) {
            logger.error(`[AssetManager] Failed to find unused assets: ${error}`);
            vscode.window.showErrorMessage(vscode.l10n.t('Failed to detect unused assets: {0}', String(error)));
        }
    }

    /**
     * 确认后删除全部未使用资源。删除前重新检测，只删仍未被引用的文件。
     */
    public async handleDeleteUnusedAssets(currentFilePath: string | undefined): Promise<void> {
        const projectRoot = currentFilePath ? ProjectUtils.findProjectRoot(currentFilePath) : undefined;
        if (!projectRoot) {
            return;
        }
        const { files, totalSize } = findUnusedAssets(projectRoot);
        if (files.length === 0) {
            vscode.window.showInformationMessage(vscode.l10n.t('No unused assets found'));
            this.handleFindUnusedAssets(currentFilePath);
            return;
        }
        const preview = files.slice(0, 15).map(f => f.path);
        if (files.length > preview.length) {
            preview.push(vscode.l10n.t('... and {0} more', files.length - preview.length));
        }
        const deleteBtn = vscode.l10n.t('Delete');
        const choice = await vscode.window.showWarningMessage(
            vscode.l10n.t('Delete {0} unused assets ({1})?', files.length, formatBytes(totalSize)),
            {
                modal: true,
                detail: preview.join('\n') + '\n\n' + vscode.l10n.t('Assets referenced only by paths built at runtime in C code cannot be detected. Check the list before deleting.')
            },
            deleteBtn
        );
        if (choice !== deleteBtn) {
            return;
        }

        const assetsDir = ProjectUtils.getAssetsDir(projectRoot);
        let deleted = 0;
        for (const file of files) {
            for (const rel of [file.path, ...file.sidecars]) {
                const abs = ProjectUtils.resolveInside(assetsDir, rel);
                if (!abs || !fs.existsSync(abs)) {
                    continue;
                }
                try {
                    fs.unlinkSync(abs);
                    this.removeConversionConfig(projectRoot, rel, false);
                    if (rel === file.path) {
                        deleted++;
                        this._panel.webview.postMessage({ command: 'assetDeleted', assetPath: `assets/${rel}` });
                    }
                } catch (error) {
                    logger.error(`[AssetManager] Failed to delete unused asset ${rel}: ${error}`);
                }
            }
        }
        vscode.window.showInformationMessage(vscode.l10n.t('Deleted {0} unused assets', deleted));
        // webview 收到 assetsLoaded 后会重新请求检测
        await this.handleLoadAssets(currentFilePath);
    }

    /**
     * 删除 3D 模型及其依赖文件（MTL、贴图等）
     */
    private async delete3DModelWithDependencies(
        modelPath: string,
        fileName: string,
        assetsDir: string
    ): Promise<void> {
        const ext = path.extname(fileName).toLowerCase();
        const baseName = path.basename(fileName, ext);
        const modelDir = path.dirname(modelPath);
        const deletedFiles: string[] = [];

        try {
            // 1. 先收集所有需要删除的文件（在删除之前）
            const filesToDelete: string[] = [modelPath];
            
            // 2. 如果是 OBJ 文件，收集 MTL 和贴图
            if (ext === '.obj') {
                const mtlPath = path.join(modelDir, `${baseName}.mtl`);
                if (fs.existsSync(mtlPath)) {
                    // 先解析 MTL 文件获取贴图列表
                    const textures = this.extractTexturesFromMtlFile(mtlPath);
                    
                    // 添加 MTL 文件到删除列表
                    filesToDelete.push(mtlPath);
                    
                    // 添加贴图文件到删除列表
                    for (const textureName of textures) {
                        const texturePath = path.join(modelDir, textureName);
                        if (fs.existsSync(texturePath)) {
                            filesToDelete.push(texturePath);
                        }
                    }
                }
            }
            
            // 3. 如果是 GLTF，收集关联的 .bin 文件和贴图
            else if (ext === '.gltf') {
                if (fs.existsSync(modelPath)) {
                    const gltfContent = fs.readFileSync(modelPath, 'utf-8');
                    const relatedFiles = this.extractGltfDependencies(gltfContent, modelDir);
                    
                    for (const relatedFile of relatedFiles) {
                        if (fs.existsSync(relatedFile)) {
                            filesToDelete.push(relatedFile);
                        }
                    }
                }
            }

            // 4. 执行删除操作
            for (const fileToDelete of filesToDelete) {
                // 贴图/缓冲路径来自模型文件内容，可能含 ../，只删 assets/ 内的文件
                if (!ProjectUtils.resolveInside(assetsDir, path.relative(assetsDir, fileToDelete))) {
                    logger.warn(`[删除3D模型] 跳过 assets 目录外的依赖: ${fileToDelete}`);
                    continue;
                }
                if (fs.existsSync(fileToDelete)) {
                    logger.info(`[删除3D模型] 删除文件: ${fileToDelete}`);
                    fs.unlinkSync(fileToDelete);
                    
                    const relativeFilePath = path.relative(assetsDir, fileToDelete).replace(/\\/g, '/');
                    deletedFiles.push(relativeFilePath);
                }
            }

            // 5. 通知前端删除引用这些资源的组件
            for (const deletedFile of deletedFiles) {
                const relativePath = `assets/${deletedFile}`;
                this._panel.webview.postMessage({
                    command: 'deleteComponentsByImagePath',
                    imagePath: relativePath
                });
            }

            logger.info(`[删除3D模型] 共删除 ${deletedFiles.length} 个文件: ${deletedFiles.join(', ')}`);
            
        } catch (error) {
            logger.error(`[删除3D模型] 删除过程出错: ${error}`);
            throw error;
        }
    }

    /**
     * 从 MTL 文件中提取贴图文件名
     */
    private extractTexturesFromMtlFile(mtlPath: string): string[] {
        try {
            const mtlContent = fs.readFileSync(mtlPath, 'utf-8');
            const textures = new Set<string>();
            const lines = mtlContent.split('\n');
            
            // 支持常见的贴图类型
            const mapTypes = ['map_Kd', 'map_Ka', 'map_Ks', 'map_Ns', 'map_d', 'map_bump', 'bump'];
            
            for (const line of lines) {
                const trimmed = line.trim();
                for (const mapType of mapTypes) {
                    if (trimmed.startsWith(mapType + ' ')) {
                        const texturePath = trimmed.substring(mapType.length + 1).trim();
                        // 移除可能的选项参数（如 -blendu on）
                        const parts = texturePath.split(/\s+/);
                        const filename = parts[parts.length - 1];
                        if (filename && !filename.startsWith('-')) {
                            textures.add(filename);
                        }
                    }
                }
            }
            
            return Array.from(textures);
        } catch (error) {
            logger.error(`[删除3D模型] 解析 MTL 文件失败: ${error}`);
            return [];
        }
    }

    /**
     * 从 GLTF 文件中提取依赖文件路径
     */
    private extractGltfDependencies(gltfContent: string, modelDir: string): string[] {
        try {
            const gltf = JSON.parse(gltfContent);
            const dependencies: string[] = [];
            
            // 提取 .bin 文件
            if (gltf.buffers) {
                for (const buffer of gltf.buffers) {
                    if (buffer.uri && !buffer.uri.startsWith('data:')) {
                        dependencies.push(path.join(modelDir, buffer.uri));
                    }
                }
            }
            
            // 提取贴图文件
            if (gltf.images) {
                for (const image of gltf.images) {
                    if (image.uri && !image.uri.startsWith('data:')) {
                        dependencies.push(path.join(modelDir, image.uri));
                    }
                }
            }
            
            return dependencies;
        } catch (error) {
            logger.error(`[删除3D模型] 解析 GLTF 文件失败: ${error}`);
            return [];
        }
    }

    /**
     * 在当前资源目录下新建一个空文件夹。
     * 命名约束:仅允许 A-Za-z0-9_.- ,不允许空格与其它符号(与用户\"无空格英文\"要求对齐)。
     * @param parentPath 相对 assets/ 目录的父路径(正斜杠,空串表示 assets 根)
     */
    public async handleCreateAssetFolder(parentPath: string | undefined, currentFilePath: string | undefined): Promise<void> {
        try {
            if (!currentFilePath) {
                vscode.window.showErrorMessage(vscode.l10n.t('Please save the design first'));
                return;
            }

            const projectRoot = ProjectUtils.findProjectRoot(currentFilePath);
            if (!projectRoot) {
                vscode.window.showErrorMessage(vscode.l10n.t('Cannot find project root (project.json)'));
                return;
            }

            const assetsDir = ProjectUtils.getAssetsDir(projectRoot);
            if (!fs.existsSync(assetsDir)) {
                fs.mkdirSync(assetsDir, { recursive: true });
            }

            const cleanedParent = (parentPath || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
            const parentDir = cleanedParent ? path.join(assetsDir, cleanedParent) : assetsDir;
            // 父路径必须存在于 assets/ 下,不允许越界
            if (cleanedParent) {
                const rel = path.relative(assetsDir, parentDir);
                if (rel.startsWith('..') || path.isAbsolute(rel)) {
                    logger.warn(`[Assets] 拒绝越界创建目录: parentPath=${parentPath}`);
                    return;
                }
                if (!fs.existsSync(parentDir)) {
                    fs.mkdirSync(parentDir, { recursive: true });
                }
            }

            // 命名规则:英文、数字、下划线、点、连字符;不允许空格与其它符号
            const nameRegex = /^[A-Za-z0-9_.-]+$/;

            // 计算默认名(new_folder / new_folder_2 / ...),避免与已有条目冲突
            const existingNames = new Set<string>();
            try {
                for (const entry of fs.readdirSync(parentDir, { withFileTypes: true })) {
                    existingNames.add(entry.name);
                }
            } catch { /* ignore */ }
            let defaultName = 'new_folder';
            if (existingNames.has(defaultName)) {
                let i = 2;
                while (existingNames.has(`new_folder_${i}`)) i++;
                defaultName = `new_folder_${i}`;
            }

            const input = await vscode.window.showInputBox({
                prompt: vscode.l10n.t('Enter new folder name'),
                value: defaultName,
                valueSelection: [0, defaultName.length],
                validateInput: (value) => {
                    const trimmed = (value || '').trim();
                    if (!trimmed || !nameRegex.test(trimmed)) {
                        return vscode.l10n.t('Invalid folder name');
                    }
                    if (existingNames.has(trimmed)) {
                        return vscode.l10n.t('Folder already exists: {0}', trimmed);
                    }
                    return null;
                }
            });

            if (!input) {
                return; // 用户取消
            }
            const finalName = input.trim();
            if (!nameRegex.test(finalName)) {
                return; // 双保险:validateInput 已阻止,理论上不会到这里
            }

            const targetDir = path.join(parentDir, finalName);
            if (fs.existsSync(targetDir)) {
                vscode.window.showErrorMessage(vscode.l10n.t('Folder already exists: {0}', finalName));
                return;
            }

            fs.mkdirSync(targetDir, { recursive: false });

            const shownRel = cleanedParent ? `${cleanedParent}/${finalName}` : finalName;
            vscode.window.showInformationMessage(vscode.l10n.t('Folder created: {0}', shownRel));
            logger.info(`[Assets] 已创建文件夹: assets/${shownRel}`);

            // 刷新资源面板
            this.handleLoadAssets(currentFilePath);
        } catch (error) {
            logger.error(`创建资源文件夹失败: ${error}`);
            vscode.window.showErrorMessage(vscode.l10n.t('Failed to create folder'));
        }
    }

    /**
     * 重命名资源文件或文件夹
     */
    public async handleRenameAsset(oldPath: string, newName: string, currentFilePath: string | undefined): Promise<void> {
        try {
            if (!currentFilePath) {
                return;
            }

            const projectRoot = ProjectUtils.findProjectRoot(currentFilePath);
            if (!projectRoot) {
                return;
            }

            const assetsDir = path.join(projectRoot, 'assets');
            const fullOldPath = ProjectUtils.resolveInside(assetsDir, oldPath);
            // 新名称只能是单段文件名，不能带目录分隔符或 ..
            const isPlainName = typeof newName === 'string' && newName !== '.' && newName !== '..'
                && !/[\\/\0]/.test(newName) && newName.trim() !== '';
            if (!fullOldPath || !isPlainName) {
                logger.warn(`[重命名资源] 拒绝非法路径: oldPath=${oldPath}, newName=${newName}`);
                return;
            }
            const dir = path.dirname(fullOldPath);
            const fullNewPath = path.join(dir, newName);

            if (fs.existsSync(fullNewPath)) {
                vscode.window.showErrorMessage(vscode.l10n.t('File name already exists'));
                return;
            }

            // 记录旧路径是否为文件夹（重命名后需要以此驱动前缀级联）
            const isFolder = fs.existsSync(fullOldPath) && fs.statSync(fullOldPath).isDirectory();

            // 计算新的相对路径
            const oldDir = path.dirname(oldPath);
            const newPath = oldDir === '.' ? newName : `${oldDir}/${newName}`;

            // 先重命名物理文件：失败时直接抛出，HML 引用保持不变
            fs.renameSync(fullOldPath, fullNewPath);

            // 更新所有 HML 文件中的引用
            const updatedCount = await this.updateAssetReferencesInHml(projectRoot, oldPath, newPath, isFolder);

            // 同步 conversion.json 中的 alwaysConvert 白名单
            this.updateAlwaysConvertPath(projectRoot, oldPath, newPath, isFolder);

            // 同步 conversion.json 中的 items 配置
            this.updateConversionConfigPath(projectRoot, oldPath, newPath, isFolder);

            if (updatedCount > 0) {
                vscode.window.showInformationMessage(
                    vscode.l10n.t('Renamed successfully, updated {0} references', updatedCount)
                );
            } else {
                vscode.window.showInformationMessage(vscode.l10n.t('Renamed successfully'));
            }

            // 重新加载资源列表
            this.handleLoadAssets(currentFilePath);
        } catch (error) {
            logger.error(`重命名资源文件失败: ${error}`);
            vscode.window.showErrorMessage(vscode.l10n.t('Failed to rename asset file'));
        }
    }

    /**
     * Update alwaysConvert paths in conversion.json after rename.
     * 文件：整表精确匹配替换；文件夹：对以 `${old}/` 为前缀的条目做批量替换。
     */
    private updateAlwaysConvertPath(projectRoot: string, oldPath: string, newPath: string, isFolder: boolean): void {
        try {
            const configService = ConversionConfigService.getInstance();
            const config = configService.loadConfig(projectRoot);
            if (!config.alwaysConvert) {
                return;
            }

            const normalizedOld = oldPath.replace(/\\/g, '/');
            const normalizedNew = newPath.replace(/\\/g, '/');

            let updated = false;
            for (const category of ['images', 'videos', 'models', 'fonts'] as const) {
                const list: string[] | undefined = config.alwaysConvert[category];
                if (!list) continue;
                for (let i = 0; i < list.length; i++) {
                    const entry = list[i];
                    if (entry === normalizedOld) {
                        list[i] = normalizedNew;
                        updated = true;
                    } else if (isFolder && entry.startsWith(normalizedOld + '/')) {
                        list[i] = normalizedNew + entry.substring(normalizedOld.length);
                        updated = true;
                    }
                }
            }

            if (updated) {
                configService.saveConfig(projectRoot, config);
                this._panel.webview.postMessage({
                    command: 'alwaysConvertUpdated',
                    alwaysConvert: config.alwaysConvert
                });
            }
        } catch (error) {
            logger.error(`[AssetManager] Failed to update alwaysConvert after rename: ${error}`);
        }
    }

    /**
     * Update conversion.json item paths after rename.
     * 文件：单条 key 改名；文件夹：对以 `${old}/` 为前缀的所有子 key 做批量改名。
     */
    private updateConversionConfigPath(projectRoot: string, oldPath: string, newPath: string, isFolder: boolean): void {
        try {
            const configService = ConversionConfigService.getInstance();
            const config = configService.loadConfig(projectRoot);
            if (!config.items) {
                return;
            }

            const normalizedOld = oldPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
            const normalizedNew = newPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');

            let changed = false;

            if (isFolder) {
                // 文件夹：把 old 自身及其所有子路径的 key 前缀替换为 new
                for (const key of Object.keys(config.items)) {
                    let nextKey: string | undefined;
                    if (key === normalizedOld) {
                        nextKey = normalizedNew;
                    } else if (key.startsWith(normalizedOld + '/')) {
                        nextKey = normalizedNew + key.substring(normalizedOld.length);
                    }
                    if (nextKey && nextKey !== key) {
                        // 避免与已有条目冲突：以新 key 已存在的条目为基础，用旧 key 补齐缺失字段
                        if (config.items[nextKey]) {
                            config.items[nextKey] = { ...config.items[key], ...config.items[nextKey] };
                        } else {
                            config.items[nextKey] = config.items[key];
                        }
                        delete config.items[key];
                        changed = true;
                    }
                }
            } else if (config.items[normalizedOld] !== undefined) {
                if (config.items[normalizedNew]) {
                    config.items[normalizedNew] = { ...config.items[normalizedOld], ...config.items[normalizedNew] };
                } else {
                    config.items[normalizedNew] = config.items[normalizedOld];
                }
                delete config.items[normalizedOld];
                changed = true;
            }

            if (changed) {
                configService.saveConfig(projectRoot, config);
                logger.info(`[AssetManager] conversion.json items 已同步重命名: ${normalizedOld} -> ${normalizedNew}${isFolder ? ' (folder)' : ''}`);

                // 通知前端重新加载配置
                this._panel.webview.postMessage({
                    command: 'conversionConfigLoaded',
                    config
                });
            }
        } catch (error) {
            logger.error(`[AssetManager] Failed to update conversion config after rename: ${error}`);
        }
    }

    /**
     * 删除 conversion.json 中已删除资源的配置
     * @param projectRoot 项目根目录
     * @param assetPath 资源相对路径（相对于 assets 目录）
     * @param isFolder 是否为文件夹
     */
    private removeConversionConfig(projectRoot: string, assetPath: string, isFolder: boolean): void {
        try {
            const configService = ConversionConfigService.getInstance();
            const config = configService.loadConfig(projectRoot);
            const normalizedPath = assetPath.replace(/\\/g, '/');
            let changed = false;

            if (isFolder) {
                // 文件夹：删除该路径及所有子路径的配置
                for (const key of Object.keys(config.items)) {
                    if (key === normalizedPath || key.startsWith(normalizedPath + '/')) {
                        delete config.items[key];
                        changed = true;
                    }
                }
            } else {
                // 单个文件
                if (config.items[normalizedPath] !== undefined) {
                    delete config.items[normalizedPath];
                    changed = true;
                }
            }

            if (changed) {
                configService.saveConfig(projectRoot, config);
                logger.info(`[删除资源] 已清理 conversion.json 中的配置: ${normalizedPath}`);

                // 通知前端重新加载配置
                this._panel.webview.postMessage({
                    command: 'conversionConfigLoaded',
                    config
                });
            }
        } catch (error) {
            logger.error(`[AssetManager] Failed to remove conversion config: ${error}`);
        }
    }

    /**
     * 更新 HML 文件中的资源引用
     * @param projectRoot 项目根目录
     * @param oldPath 旧的资源相对路径（相对于 assets 目录）
     * @param newPath 新的资源相对路径（相对于 assets 目录）
     * @param isFolder 是否为文件夹重命名。文件夹时会把 `assets/${old}/` 为前缀的所有引用替换。
     * @returns 更新的引用数量
     */
    private async updateAssetReferencesInHml(projectRoot: string, oldPath: string, newPath: string, isFolder: boolean = false): Promise<number> {
        const uiDir = path.join(projectRoot, 'ui');
        if (!fs.existsSync(uiDir)) {
            return 0;
        }

        let totalUpdated = 0;
        const oldRef = `assets/${oldPath}`;
        const newRef = `assets/${newPath}`;
        const oldPrefix = `assets/${oldPath}/`;
        const newPrefix = `assets/${newPath}/`;

        // 递归扫描 HML 文件
        const scanAndUpdate = (dir: string) => {
            const entries = fs.readdirSync(dir, { withFileTypes: true });
            for (const entry of entries) {
                const fullPath = path.join(dir, entry.name);
                if (entry.isDirectory()) {
                    scanAndUpdate(fullPath);
                } else if (entry.name.endsWith('.hml')) {
                    try {
                        let content = fs.readFileSync(fullPath, 'utf-8');
                        let matches = 0;
                        if (isFolder) {
                            // 文件夹：把 `assets/old/` 前缀替换为 `assets/new/`
                            matches = content.split(oldPrefix).length - 1;
                            if (matches > 0) {
                                content = content.split(oldPrefix).join(newPrefix);
                            }
                        } else {
                            // 文件：整串精确替换，要求后面紧跟引号（含 JSON 属性值里的 &quot;），
                            // 避免 icon.png 误伤 icon.png.bak
                            const escaped = oldRef.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                            const refRegex = new RegExp(escaped + '(?=["\'<]|&quot;|&apos;)', 'g');
                            content = content.replace(refRegex, () => {
                                matches++;
                                return newRef;
                            });
                        }
                        if (matches > 0) {
                            fs.writeFileSync(fullPath, content, 'utf-8');
                            totalUpdated += matches;
                            logger.info(`更新 HML 文件引用: ${fullPath}, 替换 ${matches} 处`);
                        }
                    } catch (error) {
                        logger.error(`更新 HML 文件失败: ${fullPath} - ${error}`);
                    }
                }
            }
        };

        scanAndUpdate(uiDir);
        return totalUpdated;
    }

    /**
     * 打开assets文件夹
     */
    public async handleOpenAssetsFolder(currentFilePath: string | undefined): Promise<void> {
        try {
            if (!currentFilePath) {
                vscode.window.showErrorMessage(vscode.l10n.t('Please save the design first'));
                return;
            }

            const projectRoot = ProjectUtils.findProjectRoot(currentFilePath);
            if (!projectRoot) {
                vscode.window.showErrorMessage(vscode.l10n.t('Cannot find project root (project.json)'));
                return;
            }

            const assetsDir = ProjectUtils.getAssetsDir(projectRoot);
            
            // 确保assets目录存在
            if (!fs.existsSync(assetsDir)) {
                fs.mkdirSync(assetsDir, { recursive: true });
            }

            // 在系统文件管理器中打开
            const uri = vscode.Uri.file(assetsDir);
            await vscode.commands.executeCommand('revealFileInOS', uri);
        } catch (error) {
            logger.error(`打开assets文件夹失败: ${error}`);
            vscode.window.showErrorMessage(vscode.l10n.t('Failed to open assets folder'));
        }
    }

    /**
     * 保存图片到assets目录并可选创建图片控件
     */
    public async handleSaveImageToAssets(
        fileName: string,
        fileData: number[],
        currentFilePath: string | undefined,
        dropPosition?: { x: number; y: number },
        targetContainerId?: string,
        relativePath?: string,
        componentId?: string,
        callbackId?: string
    ): Promise<void> {
        try {
            if (!currentFilePath) {
                vscode.window.showErrorMessage(vscode.l10n.t('Please save the design first'));
                return;
            }

            const projectRoot = ProjectUtils.findProjectRoot(currentFilePath);
            if (!projectRoot) {
                vscode.window.showErrorMessage(vscode.l10n.t('Cannot find project root (project.json)'));
                return;
            }

            const assetsDir = ProjectUtils.getAssetsDir(projectRoot);
            
            // 确保assets目录存在
            if (!fs.existsSync(assetsDir)) {
                fs.mkdirSync(assetsDir, { recursive: true });
            }

            // 构建完整路径（支持子文件夹），子目录和文件名都不能越出 assets/
            let targetDir = assetsDir;
            let assetRelativePath = fileName;
            const safeTarget = ProjectUtils.resolveInside(assetsDir, relativePath ? `${relativePath}/${fileName}` : fileName);
            if (!safeTarget || /[\\/]/.test(fileName) || (relativePath && !ProjectUtils.resolveInside(assetsDir, relativePath))) {
                logger.warn(`[保存图片] 拒绝越界路径: relativePath=${relativePath}, fileName=${fileName}`);
                return;
            }

            if (relativePath) {
                targetDir = path.join(assetsDir, relativePath);
                // 确保子目录存在
                if (!fs.existsSync(targetDir)) {
                    fs.mkdirSync(targetDir, { recursive: true });
                }
                assetRelativePath = `${relativePath}/${fileName}`;
            }

            // 保存文件
            const filePath = path.join(targetDir, fileName);
            const buffer = Buffer.from(fileData);
            fs.writeFileSync(filePath, buffer);

            // 触发资源添加事件
            this.emit('assetAdded', assetRelativePath, buffer);

            // 计算相对路径（保存到 HML 文件）
            const hmlRelativePath = `assets/${assetRelativePath}`;

            // 如果提供了位置和容器ID，则创建图片控件
            if (dropPosition && targetContainerId) {
                const imageSize = this.getImageSize(filePath);
                
                this._panel.webview.postMessage({
                    command: 'createImageComponent',
                    imagePath: hmlRelativePath,
                    dropPosition,
                    targetContainerId,
                    imageSize
                });
            } else if (componentId) {
                // 如果提供了 componentId，则更新现有组件的图片路径和尺寸
                const imageSize = this.getImageSize(filePath);
                this._panel.webview.postMessage({
                    command: 'updateImagePath',
                    componentId: componentId,
                    path: hmlRelativePath,
                    imageSize
                });
            } else if (callbackId) {
                // 如果提供了 callbackId，则返回保存的路径（用于定时器动作等场景）
                this._panel.webview.postMessage({
                    command: 'imageSaved',
                    callbackId: callbackId,
                    path: hmlRelativePath
                });
            }

            // 重新加载资源列表
            this.handleLoadAssets(currentFilePath);

            vscode.window.showInformationMessage(vscode.l10n.t('Image saved to {0}', hmlRelativePath));
        } catch (error) {
            logger.error(`保存图片到assets失败: ${error}`);
            vscode.window.showErrorMessage(vscode.l10n.t('Failed to save image'));
        }
    }
    
    /**
     * 处理选择图片路径
     */
    public async handleSelectImagePath(componentId: string | undefined, propertyName: string | undefined, callbackId: string | undefined, currentFilePath: string | undefined): Promise<void> {
        try {
            const options: vscode.OpenDialogOptions = {
                canSelectFiles: true,
                canSelectFolders: false,
                canSelectMany: false,
                defaultUri: this.getDefaultDialogUri(currentFilePath),
                filters: {
                    'Images': ['png', 'jpg', 'jpeg', 'gif', 'bmp', 'svg', 'webp', 'bin']
                },
                openLabel: vscode.l10n.t('Select Image')
            };

            const fileUri = await vscode.window.showOpenDialog(options);
            if (fileUri && fileUri.length > 0) {
                const filePath = fileUri[0].fsPath;
                const fileName = path.basename(filePath);

                AssetManager.rememberPath(filePath, false);
                
                if (!currentFilePath) {
                    vscode.window.showErrorMessage(vscode.l10n.t('Cannot determine project path'));
                    return;
                }

                const projectRoot = ProjectUtils.findProjectRoot(currentFilePath);
                if (!projectRoot) {
                    vscode.window.showErrorMessage(vscode.l10n.t('Cannot find project root (project.json)'));
                    return;
                }

                const assetsDir = path.join(projectRoot, 'assets');
                
                // 检查文件是否已经在 assets 目录中
                const normalizedFilePath = path.normalize(filePath);
                const normalizedAssetsDir = path.normalize(assetsDir);
                
                let relativePath: string;
                let targetPath: string;
                
                if (normalizedFilePath.startsWith(normalizedAssetsDir)) {
                    // 文件已经在 assets 目录中，保持原有路径结构
                    const relativeToAssets = path.relative(assetsDir, filePath).replace(/\\/g, '/');
                    relativePath = `assets/${relativeToAssets}`;
                    targetPath = filePath; // 不需要复制
                    logger.info(`[AssetManager] 文件已在 assets 目录中: ${relativePath}`);
                } else {
                    // 文件在外部，复制到 assets 根目录
                    targetPath = path.join(assetsDir, fileName);
                    
                    // 如果目标文件已存在，询问是否覆盖
                    if (fs.existsSync(targetPath)) {
                        const result = await vscode.window.showWarningMessage(
                            vscode.l10n.t('File {0} already exists. Overwrite?', fileName),
                            vscode.l10n.t('Overwrite'),
                            vscode.l10n.t('Cancel')
                        );
                        
                        if (result !== vscode.l10n.t('Overwrite')) {
                            return;
                        }
                    }
                    
                    // 复制文件到 assets 目录
                    await fs.promises.copyFile(filePath, targetPath);
                    relativePath = `assets/${fileName}`;
                    logger.info(`[AssetManager] 图片已复制到: ${relativePath}`);

                    // 触发资源添加事件
                    try {
                        const content = await fs.promises.readFile(targetPath);
                        this.emit('assetAdded', fileName, content);
                    } catch (e) {
                        logger.error(`[AssetManager] 读取复制文件失败: ${e}`);
                    }
                }
                
                // 获取图片尺寸
                const imageSize = this.getImageSize(targetPath);
                
                // 根据不同的调用场景发送不同的消息
                if (callbackId) {
                    // 用于定时器动作等需要回调的场景
                    this._panel.webview.postMessage({
                        command: 'imageSaved',
                        callbackId: callbackId,
                        path: relativePath
                    });
                } else if (componentId) {
                    // 用于更新组件属性的场景
                    this._panel.webview.postMessage({
                        command: 'updateImagePath',
                        componentId: componentId,
                        propertyName: propertyName || 'src',
                        path: relativePath,
                        imageSize
                    });
                }
                
                // 重新加载资源列表
                this.handleLoadAssets(currentFilePath);
            }
        } catch (error) {
            logger.error(`[AssetManager] 选择图片失败: ${error}`);
            vscode.window.showErrorMessage(vscode.l10n.t('Failed to select image'));
        }
    }

    /**
     * 处理选择视频文件路径
     */
    public async handleSelectVideoPath(componentId: string | undefined, currentFilePath: string | undefined): Promise<void> {
        try {
            const options: vscode.OpenDialogOptions = {
                canSelectFiles: true,
                canSelectFolders: false,
                canSelectMany: false,
                defaultUri: this.getDefaultDialogUri(currentFilePath),
                filters: {
                    'Video': ['mp4', 'avi', 'mov', 'mkv', 'webm', 'gif']
                },
                openLabel: vscode.l10n.t('Select Video')
            };

            const fileUri = await vscode.window.showOpenDialog(options);
            if (fileUri && fileUri.length > 0) {
                const filePath = fileUri[0].fsPath;
                const fileName = path.basename(filePath);

                AssetManager.rememberPath(filePath, false);

                if (!currentFilePath) {
                    vscode.window.showErrorMessage(vscode.l10n.t('Cannot determine project path'));
                    return;
                }

                const projectRoot = ProjectUtils.findProjectRoot(currentFilePath);
                if (!projectRoot) {
                    vscode.window.showErrorMessage(vscode.l10n.t('Cannot find project root (project.json)'));
                    return;
                }

                const assetsDir = path.join(projectRoot, 'assets');
                const normalizedFilePath = path.normalize(filePath);
                const normalizedAssetsDir = path.normalize(assetsDir);

                let relativePath: string;

                if (normalizedFilePath.startsWith(normalizedAssetsDir)) {
                    const relativeToAssets = path.relative(assetsDir, filePath).replace(/\\/g, '/');
                    relativePath = `assets/${relativeToAssets}`;
                } else {
                    const targetPath = path.join(assetsDir, fileName);

                    if (fs.existsSync(targetPath)) {
                        const result = await vscode.window.showWarningMessage(
                            vscode.l10n.t('File {0} already exists. Overwrite?', fileName),
                            vscode.l10n.t('Overwrite'),
                            vscode.l10n.t('Cancel')
                        );
                        if (result !== vscode.l10n.t('Overwrite')) {
                            return;
                        }
                    }

                    await fs.promises.copyFile(filePath, targetPath);
                    relativePath = `assets/${fileName}`;
                    logger.info(`[AssetManager] 视频已复制到: ${relativePath}`);

                    try {
                        const content = await fs.promises.readFile(targetPath);
                        this.emit('assetAdded', fileName, content);
                    } catch (e) {
                        logger.error(`[AssetManager] 读取复制文件失败: ${e}`);
                    }
                }

                if (componentId) {
                    this._panel.webview.postMessage({
                        command: 'updateImagePath',
                        componentId: componentId,
                        propertyName: 'src',
                        path: relativePath
                    });
                }

                this.handleLoadAssets(currentFilePath);
            }
        } catch (error) {
            logger.error(`[AssetManager] 选择视频失败: ${error}`);
            vscode.window.showErrorMessage(vscode.l10n.t('Failed to select video'));
        }
    }

    /**
     * 处理选择文件夹中的图片序列
     */
    public async handleSelectFolderImages(callbackId: string | undefined, currentFilePath: string | undefined): Promise<void> {
        try {
            const options: vscode.OpenDialogOptions = {
                canSelectFiles: false,
                canSelectFolders: true,
                canSelectMany: false,
                defaultUri: this.getDefaultDialogUri(currentFilePath),
                openLabel: vscode.l10n.t('Select Folder')
            };

            const folderUri = await vscode.window.showOpenDialog(options);
            if (folderUri && folderUri.length > 0) {
                const folderPath = folderUri[0].fsPath;

                AssetManager.rememberPath(folderPath, true);

                if (!currentFilePath) {
                    vscode.window.showErrorMessage(vscode.l10n.t('Cannot determine project path'));
                    return;
                }

                const projectRoot = ProjectUtils.findProjectRoot(currentFilePath);
                if (!projectRoot) {
                    vscode.window.showErrorMessage(vscode.l10n.t('Cannot find project root (project.json)'));
                    return;
                }

                const assetsDir = path.join(projectRoot, 'assets');
                
                // 读取文件夹中的所有图片文件
                const imageExtensions = ['.png', '.jpg', '.jpeg', '.gif', '.bmp', '.svg', '.webp', '.bin'];
                const files = await fs.promises.readdir(folderPath);
                const imageFiles = files
                    .filter(file => {
                        const ext = path.extname(file).toLowerCase();
                        return imageExtensions.includes(ext);
                    })
                    .sort(); // 按文件名排序
                
                if (imageFiles.length === 0) {
                    vscode.window.showWarningMessage(vscode.l10n.t('No image files found in selected folder'));
                    return;
                }
                
                // 检查文件夹是否已经在 assets 目录中
                const normalizedFolderPath = path.normalize(folderPath);
                const normalizedAssetsDir = path.normalize(assetsDir);
                
                const imagePaths: string[] = [];
                
                if (normalizedFolderPath.startsWith(normalizedAssetsDir)) {
                    // 文件夹已经在 assets 目录中
                    for (const file of imageFiles) {
                        const filePath = path.join(folderPath, file);
                        const relativeToAssets = path.relative(assetsDir, filePath).replace(/\\/g, '/');
                        imagePaths.push(`assets/${relativeToAssets}`);
                    }
                    logger.info(`[AssetManager] 文件夹已在 assets 目录中，找到 ${imageFiles.length} 张图片`);
                } else {
                    // 文件夹在外部，需要复制
                    const folderName = path.basename(folderPath);
                    const targetFolder = path.join(assetsDir, folderName);
                    
                    // 检查目标文件夹是否存在
                    if (fs.existsSync(targetFolder)) {
                        const result = await vscode.window.showWarningMessage(
                            vscode.l10n.t('Folder {0} already exists in assets. Overwrite?', folderName),
                            vscode.l10n.t('Overwrite'),
                            vscode.l10n.t('Cancel')
                        );
                        
                        if (result !== vscode.l10n.t('Overwrite')) {
                            return;
                        }
                    } else {
                        // 创建目标文件夹
                        await fs.promises.mkdir(targetFolder, { recursive: true });
                    }
                    
                    // 复制所有图片文件
                    for (const file of imageFiles) {
                        const sourcePath = path.join(folderPath, file);
                        const targetPath = path.join(targetFolder, file);
                        await fs.promises.copyFile(sourcePath, targetPath);
                        imagePaths.push(`assets/${folderName}/${file}`);
                    }
                    logger.info(`[AssetManager] 已复制 ${imageFiles.length} 张图片到 assets/${folderName}`);
                }
                
                // 发送消息给前端
                if (callbackId) {
                    this._panel.webview.postMessage({
                        command: 'folderImagesSelected',
                        callbackId: callbackId,
                        paths: imagePaths
                    });
                }
                
                // 重新加载资源列表
                this.handleLoadAssets(currentFilePath);
                
                vscode.window.showInformationMessage(
                    vscode.l10n.t('Successfully imported {0} images', imageFiles.length.toString())
                );
            }
        } catch (error) {
            logger.error(`[AssetManager] 选择文件夹失败: ${error}`);
            vscode.window.showErrorMessage(vscode.l10n.t('Failed to select folder'));
        }
    }

    /**
     * 处理选择文件夹路径（用于 hg_menu_cellular 图标集配置）
     * 弹出文件夹选择对话框，扫描图片文件，将路径列表返回前端
     */
    public async handleSelectFolderPath(componentId: string, currentFilePath: string | undefined): Promise<void> {
        try {
            const options: vscode.OpenDialogOptions = {
                canSelectFiles: false,
                canSelectFolders: true,
                canSelectMany: false,
                defaultUri: this.getDefaultDialogUri(currentFilePath),
                openLabel: vscode.l10n.t('Select Folder')
            };

            const folderUri = await vscode.window.showOpenDialog(options);
            if (folderUri && folderUri.length > 0) {
                const folderPath = folderUri[0].fsPath;

                AssetManager.rememberPath(folderPath, true);

                if (!currentFilePath) {
                    vscode.window.showErrorMessage(vscode.l10n.t('Cannot determine project path'));
                    return;
                }

                const projectRoot = ProjectUtils.findProjectRoot(currentFilePath);
                if (!projectRoot) {
                    vscode.window.showErrorMessage(vscode.l10n.t('Cannot find project root (project.json)'));
                    return;
                }

                const assetsDir = path.join(projectRoot, 'assets');
                const imageExtensions = ['.png', '.jpg', '.jpeg', '.bmp'];

                // 读取文件夹中的图片文件
                let files: string[] = [];
                try {
                    files = await fs.promises.readdir(folderPath);
                } catch (e) {
                    logger.warn(`[AssetManager] 无法读取文件夹: ${folderPath}, ${e}`);
                    vscode.window.showErrorMessage(vscode.l10n.t('Failed to read folder'));
                    return;
                }

                const imageFiles = files
                    .filter(file => imageExtensions.includes(path.extname(file).toLowerCase()))
                    .sort();

                // 检查文件夹是否已在 assets 目录中
                const normalizedFolderPath = path.normalize(folderPath);
                const normalizedAssetsDir = path.normalize(assetsDir);

                const imagePaths: string[] = [];
                let folderRelativePath: string;

                if (normalizedFolderPath.startsWith(normalizedAssetsDir)) {
                    // 文件夹已在 assets 目录中，直接计算相对路径
                    folderRelativePath = path.relative(assetsDir, folderPath).replace(/\\/g, '/');
                    for (const file of imageFiles) {
                        const filePath = path.join(folderPath, file);
                        const relativeToAssets = path.relative(assetsDir, filePath).replace(/\\/g, '/');
                        imagePaths.push(`assets/${relativeToAssets}`);
                    }
                    logger.info(`[AssetManager] 文件夹已在 assets 目录中，找到 ${imageFiles.length} 张图片`);
                } else {
                    // 文件夹在外部，复制到 assets 目录
                    const folderName = path.basename(folderPath);
                    const targetFolder = path.join(assetsDir, folderName);
                    folderRelativePath = folderName;

                    if (!fs.existsSync(targetFolder)) {
                        await fs.promises.mkdir(targetFolder, { recursive: true });
                    }

                    for (const file of imageFiles) {
                        const sourcePath = path.join(folderPath, file);
                        const targetPath = path.join(targetFolder, file);
                        if (!fs.existsSync(targetPath)) {
                            await fs.promises.copyFile(sourcePath, targetPath);
                        }
                        imagePaths.push(`assets/${folderName}/${file}`);
                    }
                    logger.info(`[AssetManager] 已复制 ${imageFiles.length} 张图片到 assets/${folderName}`);
                }

                // 返回扫描结果给前端
                this._panel.webview.postMessage({
                    command: 'folderPathSelected',
                    componentId: componentId,
                    imagePaths: imagePaths,
                    folderPath: folderRelativePath
                });

                // 刷新资源列表
                this.handleLoadAssets(currentFilePath);
            }
        } catch (error) {
            logger.error(`[AssetManager] 选择文件夹路径失败: ${error}`);
            vscode.window.showErrorMessage(vscode.l10n.t('Failed to select folder'));
        }
    }

    /**
     * 处理选择玻璃形状路径
     */
    public async handleSelectGlassPath(componentId: string, currentFilePath: string | undefined): Promise<void> {
        try {
            const options: vscode.OpenDialogOptions = {
                canSelectFiles: true,
                canSelectFolders: false,
                canSelectMany: false,
                defaultUri: this.getDefaultDialogUri(currentFilePath),
                filters: {
                    'Glass Shape': ['glass']
                },
                openLabel: '选择玻璃形状文件'
            };

            const fileUri = await vscode.window.showOpenDialog(options);
            if (fileUri && fileUri.length > 0) {
                const filePath = fileUri[0].fsPath;
                const fileName = path.basename(filePath);

                AssetManager.rememberPath(filePath, false);
                
                if (!currentFilePath) {
                    vscode.window.showErrorMessage('无法确定项目路径');
                    return;
                }

                const projectRoot = ProjectUtils.findProjectRoot(currentFilePath);
                if (!projectRoot) {
                    vscode.window.showErrorMessage('无法找到项目根目录');
                    return;
                }

                const assetsDir = path.join(projectRoot, 'assets');
                const targetPath = path.join(assetsDir, fileName);

                // 复制文件到 assets 目录
                await fs.promises.copyFile(filePath, targetPath);
                
                // 发送相对路径到webview
                const relativePath = `assets/${fileName}`;
                this._panel.webview.postMessage({
                    command: 'updateGlassPath',
                    componentId: componentId,
                    path: relativePath
                });
                
                logger.info(`[AssetManager] 玻璃形状文件已复制到: ${relativePath}`);
            }
        } catch (error) {
            logger.error(`[AssetManager] 选择玻璃形状文件失败: ${error}`);
            vscode.window.showErrorMessage('选择玻璃形状文件失败');
        }
    }

    public async handleSelectFontPath(componentId: string, currentFilePath: string | undefined): Promise<void> {
        try {
            const options: vscode.OpenDialogOptions = {
                canSelectFiles: true,
                canSelectFolders: false,
                canSelectMany: false,
                defaultUri: this.getDefaultDialogUri(currentFilePath),
                filters: {
                    'Font Files': ['ttf', 'otf', 'woff', 'woff2']
                },
                openLabel: '选择字体文件'
            };

            const fileUri = await vscode.window.showOpenDialog(options);
            if (fileUri && fileUri.length > 0) {
                const filePath = fileUri[0].fsPath;
                const fileName = path.basename(filePath);

                AssetManager.rememberPath(filePath, false);

                if (!currentFilePath) {
                    vscode.window.showErrorMessage('无法确定项目路径');
                    return;
                }

                const projectRoot = ProjectUtils.findProjectRoot(currentFilePath);
                if (!projectRoot) {
                    vscode.window.showErrorMessage('无法找到项目根目录');
                    return;
                }

                const assetsDir = path.join(projectRoot, 'assets');
                const targetPath = path.join(assetsDir, fileName);

                if (!fs.existsSync(targetPath)) {
                    await fs.promises.copyFile(filePath, targetPath);
                }

                const vfsPath = `/${fileName}`;
                this._panel.webview.postMessage({
                    command: 'fontPathSelected',
                    componentId,
                    path: vfsPath
                });

                logger.info(`[AssetManager] 字体文件已选择: ${vfsPath}`);
            }
        } catch (error) {
            logger.error(`[AssetManager] 选择字体文件失败: ${error}`);
            vscode.window.showErrorMessage('选择字体文件失败');
        }
    }

    /**
     * Get asset file metadata (dimensions, file size) for display in config panel
     */
    public async handleGetAssetMetadata(
        relativePath: string,
        currentFilePath: string | undefined
    ): Promise<void> {
        try {
            if (!currentFilePath) {
                return;
            }

            const projectRoot = ProjectUtils.findProjectRoot(currentFilePath);
            if (!projectRoot) {
                return;
            }

            const assetsDir = ProjectUtils.getAssetsDir(projectRoot);
            const absolutePath = path.join(assetsDir, relativePath);

            if (!fs.existsSync(absolutePath)) {
                return;
            }

            const stats = fs.statSync(absolutePath);
            const ext = path.extname(absolutePath).toLowerCase();
            const imageExts = ['.png', '.jpg', '.jpeg', '.gif', '.bmp', '.webp', '.svg'];
            const videoExts = ['.mp4', '.avi', '.mov', '.mkv', '.webm'];

            const metadata: any = {
                relativePath,
                fileSize: stats.size,
            };

            if (imageExts.includes(ext)) {
                const size = this.getImageSize(absolutePath);
                if (size.width > 0 && size.height > 0) {
                    metadata.width = size.width;
                    metadata.height = size.height;
                }
            } else if (videoExts.includes(ext)) {
                const size = await this.getVideoSizeAsync(absolutePath);
                if (size.width > 0 && size.height > 0) {
                    metadata.width = size.width;
                    metadata.height = size.height;
                }
            }

            this._panel.webview.postMessage({
                command: 'assetMetadata',
                metadata
            });
        } catch (error) {
            logger.error(`[AssetManager] Failed to get asset metadata: ${error}`);
        }
    }

    /**
     * 处理获取图片尺寸请求
     */
    public handleGetImageSize(
        imagePath: string,
        dropPosition: { x: number; y: number },
        targetContainerId: string,
        currentFilePath: string | undefined
    ): void {
        try {
            if (!currentFilePath) {
                return;
            }

            const projectRoot = ProjectUtils.findProjectRoot(currentFilePath);
            if (!projectRoot) {
                return;
            }

            const absolutePath = path.join(projectRoot, imagePath);
            const imageSize = this.getImageSize(absolutePath);

            this._panel.webview.postMessage({
                command: 'createImageComponent',
                imagePath,
                dropPosition,
                targetContainerId,
                imageSize
            });
        } catch (error) {
            logger.error(`[AssetManager] 获取图片尺寸失败: ${error}`);
        }
    }

    /**
     * 处理获取 GIF 尺寸请求
     */
    public handleGetGifSize(
        gifPath: string,
        dropPosition: { x: number; y: number },
        targetContainerId: string,
        currentFilePath: string | undefined
    ): void {
        try {
            if (!currentFilePath) {
                return;
            }

            const projectRoot = ProjectUtils.findProjectRoot(currentFilePath);
            if (!projectRoot) {
                return;
            }

            const absolutePath = path.join(projectRoot, gifPath);
            const imageSize = this.getImageSize(absolutePath);

            this._panel.webview.postMessage({
                command: 'createGifComponent',
                gifPath,
                dropPosition,
                targetContainerId,
                imageSize
            });
        } catch (error) {
            logger.error(`[AssetManager] 获取 GIF 尺寸失败: ${error}`);
        }
    }

    /**
     * 处理获取图片尺寸并更新现有组件
     */
    public handleGetImageSizeForComponent(
        componentId: string,
        imagePath: string,
        currentFilePath: string | undefined
    ): void {
        try {
            if (!currentFilePath || !componentId || !imagePath) {
                return;
            }

            const projectRoot = ProjectUtils.findProjectRoot(currentFilePath);
            if (!projectRoot) {
                return;
            }

            const absolutePath = path.join(projectRoot, imagePath);
            if (!fs.existsSync(absolutePath)) {
                return;
            }

            const imageSize = this.getImageSize(absolutePath);

            this._panel.webview.postMessage({
                command: 'updateImagePath',
                componentId,
                path: imagePath,
                imageSize
            });
        } catch (error) {
            logger.error(`[AssetManager] 获取图片尺寸失败: ${error}`);
        }
    }

    /**
     * 处理创建3D组件请求
     */
    public handleCreate3DComponent(
        modelPath: string,
        dropPosition: { x: number; y: number },
        targetContainerId: string,
        currentFilePath: string | undefined
    ): void {
        try {
            if (!currentFilePath) {
                return;
            }

            this._panel.webview.postMessage({
                command: 'create3DComponent',
                modelPath,
                dropPosition,
                targetContainerId
            });
        } catch (error) {
            logger.error(`[AssetManager] 创建3D组件失败: ${error}`);
        }
    }

    /**
     * Copy a built-in 3D sample into the current project and return its asset path.
     * Each sample has one fixed directory; shipped files are refreshed when they change.
     */
    public ensureBuiltin3DSample(
        sampleId: string,
        currentFilePath: string | undefined
    ): { success: boolean; modelPath?: string; error?: string } {
        const sample = AssetManager.BUILTIN_3D_SAMPLES[sampleId];
        if (!sample) {
            return { success: false, error: `Unknown 3D sample: ${sampleId}` };
        }
        if (!currentFilePath) {
            return { success: false, error: 'No active design file' };
        }
        if (!this._extensionUri) {
            return { success: false, error: 'Extension resource path is unavailable' };
        }

        const projectRoot = ProjectUtils.findProjectRoot(currentFilePath);
        if (!projectRoot) {
            return { success: false, error: 'Project root not found' };
        }

        const sourceDir = path.join(this._extensionUri.fsPath, 'resources', 'samples', '3d', sample.dir);
        const missingSource = sample.files.find(file => !fs.existsSync(path.join(sourceDir, file)));
        if (missingSource) {
            return { success: false, error: `Built-in sample file missing: ${missingSource}` };
        }

        const assetsDir = ProjectUtils.getAssetsDir(projectRoot);
        const dirName = `honeygui_${sampleId}`;
        const relativeDir = `assets/3d/samples/${dirName}`;
        const targetDir = path.join(assetsDir, '3d', 'samples', dirName);
        fs.mkdirSync(targetDir, { recursive: true });
        for (const file of sample.files) {
            const src = path.join(sourceDir, file);
            const dst = path.join(targetDir, file);
            if (!fs.existsSync(dst) || !fs.readFileSync(dst).equals(fs.readFileSync(src))) {
                fs.copyFileSync(src, dst);
            }
        }
        logger.info(`[AssetManager] Synced built-in 3D sample ${sampleId} to ${relativeDir}`);
        return { success: true, modelPath: `${relativeDir}/${sample.model}` };
    }

    /** 内置 3D 示例目录（含缩略图 webview 地址），用于空组件里的示例预览 */
    public getBuiltin3DSampleCatalog(): Array<{ id: string; thumbnail?: string }> {
        if (!this._extensionUri) {
            return [];
        }
        const extensionPath = this._extensionUri.fsPath;
        return Object.keys(AssetManager.BUILTIN_3D_SAMPLES).map(id => {
            const sample = AssetManager.BUILTIN_3D_SAMPLES[id];
            const thumbnailPath = path.join(extensionPath, 'resources', 'samples', '3d', sample.dir, 'thumbnail.png');
            return {
                id,
                thumbnail: fs.existsSync(thumbnailPath)
                    ? `data:image/png;base64,${fs.readFileSync(thumbnailPath).toString('base64')}`
                    : undefined,
            };
        });
    }

    /**
     * 处理获取视频尺寸请求
     */
    public async handleGetVideoSize(
        videoPath: string,
        dropPosition: { x: number; y: number },
        targetContainerId: string,
        currentFilePath: string | undefined
    ): Promise<void> {
        try {
            if (!currentFilePath) {
                return;
            }

            const projectRoot = ProjectUtils.findProjectRoot(currentFilePath);
            if (!projectRoot) {
                return;
            }

            const absolutePath = path.join(projectRoot, videoPath);
            const videoSize = await this.getVideoSizeAsync(absolutePath);

            this._panel.webview.postMessage({
                command: 'createVideoComponent',
                videoPath,
                dropPosition,
                targetContainerId,
                videoSize
            });
        } catch (error) {
            logger.error(`[AssetManager] 获取视频尺寸失败: ${error}`);
        }
    }

    /**
     * 处理属性面板获取视频尺寸请求
     */
    public async handleGetVideoSizeForProperty(
        videoPath: string,
        componentId: string,
        currentFilePath: string | undefined
    ): Promise<void> {
        try {
            if (!currentFilePath) {
                return;
            }

            const projectRoot = ProjectUtils.findProjectRoot(currentFilePath);
            if (!projectRoot) {
                return;
            }

            const absolutePath = path.join(projectRoot, videoPath);
            const videoSize = await this.getVideoSizeAsync(absolutePath);

            this._panel.webview.postMessage({
                command: 'updateVideoSize',
                componentId,
                videoSize
            });
        } catch (error) {
            logger.error(`[AssetManager] 获取视频尺寸失败: ${error}`);
        }
    }

    /**
     * 处理画布组件获取视频自然尺寸请求（不修改组件状态，仅用于 VideoWidget 预览）
     */
    public async handleGetVideoNaturalSize(
        videoPath: string,
        currentFilePath: string | undefined
    ): Promise<void> {
        try {
            if (!currentFilePath) {
                return;
            }

            const projectRoot = ProjectUtils.findProjectRoot(currentFilePath);
            if (!projectRoot) {
                return;
            }

            const absolutePath = path.join(projectRoot, videoPath);
            const videoSize = await this.getVideoSizeAsync(absolutePath);

            this._panel.webview.postMessage({
                command: 'videoNaturalSizeResult',
                videoPath,
                width: videoSize.width,
                height: videoSize.height
            });
        } catch (error) {
            logger.error(`[AssetManager] 获取视频自然尺寸失败: ${error}`);
        }
    }

    /**
     * 处理创建视频组件请求（已废弃，使用 handleGetVideoSize）
     */
    public handleCreateVideoComponent(
        videoPath: string,
        dropPosition: { x: number; y: number },
        targetContainerId: string,
        currentFilePath: string | undefined
    ): void {
        try {
            if (!currentFilePath) {
                return;
            }

            this._panel.webview.postMessage({
                command: 'createVideoComponent',
                videoPath,
                dropPosition,
                targetContainerId
            });
        } catch (error) {
            logger.error(`[AssetManager] 创建视频组件失败: ${error}`);
        }
    }

    /**
     * 处理创建 SVG 组件请求
     */
    public handleCreateSvgComponent(
        svgPath: string,
        dropPosition: { x: number; y: number },
        targetContainerId: string,
        currentFilePath: string | undefined
    ): void {
        try {
            if (!currentFilePath) {
                return;
            }

            // 获取 SVG 尺寸
            const projectRoot = path.dirname(path.dirname(currentFilePath));
            const fullPath = path.join(projectRoot, svgPath);
            const size = this.getSvgSize(fullPath);

            this._panel.webview.postMessage({
                command: 'createSvgComponent',
                svgPath,
                dropPosition,
                targetContainerId,
                size
            });
        } catch (error) {
            logger.error(`[AssetManager] 创建 SVG 组件失败: ${error}`);
        }
    }

    /**
     * 处理创建 Glass 组件请求
     */
    public handleCreateGlassComponent(
        glassPath: string,
        dropPosition: { x: number; y: number },
        targetContainerId: string,
        currentFilePath: string | undefined
    ): void {
        try {
            if (!currentFilePath) {
                return;
            }

            // 获取 Glass 文件尺寸（按 SVG 格式解析）
            const projectRoot = path.dirname(path.dirname(currentFilePath));
            const fullPath = path.join(projectRoot, glassPath);
            const size = this.getSvgSize(fullPath);

            this._panel.webview.postMessage({
                command: 'createGlassComponent',
                glassPath,
                dropPosition,
                targetContainerId,
                size
            });
        } catch (error) {
            logger.error(`[AssetManager] 创建 Glass 组件失败: ${error}`);
        }
    }

    /**
     * 处理创建 Lottie 组件请求
     */
    public handleCreateLottieComponent(
        lottiePath: string,
        dropPosition: { x: number; y: number },
        targetContainerId: string,
        currentFilePath: string | undefined
    ): void {
        try {
            if (!currentFilePath) {
                return;
            }

            // 获取 Lottie 文件尺寸（目前默认为 150x150，或者可以尝试读取 json）
            // 这里简单处理，前端默认值
            
            this._panel.webview.postMessage({
                command: 'createLottieComponent',
                lottiePath,
                dropPosition,
                targetContainerId
            });
        } catch (error) {
            logger.error(`[AssetManager] 创建 Lottie 组件失败: ${error}`);
        }
    }

    /**
     * 获取 SVG 尺寸
     */
    private getSvgSize(filePath: string): { width: number; height: number } {
        try {
            const content = fs.readFileSync(filePath, 'utf-8');
            
            // 解析 SVG 中的图形元素，计算实际边界
            const bbox = this.calculateSvgGraphicsBoundingBox(content);
            if (bbox) {
                const width = Math.ceil(bbox.maxX - bbox.minX);
                const height = Math.ceil(bbox.maxY - bbox.minY);
                if (width > 0 && height > 0) {
                    return { width, height };
                }
            }
            
            // 如果无法计算边界，回退到 SVG 属性
            const widthMatch = content.match(/width\s*=\s*["']?(\d+)/);
            const heightMatch = content.match(/height\s*=\s*["']?(\d+)/);
            
            const width = widthMatch ? parseInt(widthMatch[1], 10) : 100;
            const height = heightMatch ? parseInt(heightMatch[1], 10) : 100;
            
            return { width, height };
        } catch (error) {
            return { width: 100, height: 100 };
        }
    }

    /**
     * 计算 SVG 图形元素的边界框（与 glass generator 逻辑一致）
     */
    private calculateSvgGraphicsBoundingBox(svgContent: string): { minX: number; minY: number; maxX: number; maxY: number } | null {
        const points: Array<{x: number, y: number}> = [];
        
        // 解析 <path d="..."> 元素
        const pathPattern = /<path[^>]*\sd="([^"]*)"[^>]*>/gi;
        let match;
        while ((match = pathPattern.exec(svgContent)) !== null) {
            const pathData = match[1].trim();
            if (pathData) {
                points.push(...this.svgPathToPoints(pathData));
            }
        }
        
        // 解析 <polygon points="..."> 元素
        const polygonPattern = /<polygon[^>]*\spoints="([^"]*)"[^>]*>/gi;
        while ((match = polygonPattern.exec(svgContent)) !== null) {
            const pointsData = match[1].trim();
            if (pointsData) {
                points.push(...this.parsePolygonPoints(pointsData));
            }
        }
        
        // 解析 <polyline points="..."> 元素
        const polylinePattern = /<polyline[^>]*\spoints="([^"]*)"[^>]*>/gi;
        while ((match = polylinePattern.exec(svgContent)) !== null) {
            const pointsData = match[1].trim();
            if (pointsData) {
                points.push(...this.parsePolygonPoints(pointsData));
            }
        }
        
        // 解析 <circle> 元素
        const circlePattern = /<circle[^>]*>/gi;
        while ((match = circlePattern.exec(svgContent)) !== null) {
            const circlePoints = this.parseCirclePoints(match[0]);
            if (circlePoints) {
                points.push(...circlePoints);
            }
        }
        
        // 解析 <ellipse> 元素
        const ellipsePattern = /<ellipse[^>]*>/gi;
        while ((match = ellipsePattern.exec(svgContent)) !== null) {
            const ellipsePoints = this.parseEllipsePoints(match[0]);
            if (ellipsePoints) {
                points.push(...ellipsePoints);
            }
        }
        
        if (points.length === 0) {
            return null;
        }
        
        // 计算边界
        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
        for (const p of points) {
            if (p.x < minX) minX = p.x;
            if (p.y < minY) minY = p.y;
            if (p.x > maxX) maxX = p.x;
            if (p.y > maxY) maxY = p.y;
        }
        
        return { minX, minY, maxX, maxY };
    }

    /**
     * 将 SVG path d 属性转换为点数组
     */
    private svgPathToPoints(pathData: string): Array<{x: number, y: number}> {
        const points: Array<{x: number, y: number}> = [];
        const commandPattern = /([MLHVCSQTAZ])\s*([^MLHVCSQTAZ]*)/gi;
        let currentX = 0, currentY = 0;
        let match;

        while ((match = commandPattern.exec(pathData)) !== null) {
            const cmd = match[1].toUpperCase();
            const params = match[2].trim();
            const numbers = params.match(/-?\d+\.?\d*/g)?.map(Number) || [];

            switch (cmd) {
                case 'M':
                case 'L':
                    if (numbers.length >= 2) {
                        currentX = numbers[0];
                        currentY = numbers[1];
                        points.push({ x: currentX, y: currentY });
                    }
                    break;
                case 'H':
                    if (numbers.length >= 1) {
                        currentX = numbers[0];
                        points.push({ x: currentX, y: currentY });
                    }
                    break;
                case 'V':
                    if (numbers.length >= 1) {
                        currentY = numbers[0];
                        points.push({ x: currentX, y: currentY });
                    }
                    break;
                case 'C':
                    // 三次贝塞尔曲线：采样多个点
                    if (numbers.length >= 6) {
                        const p0 = { x: currentX, y: currentY };
                        const p1 = { x: numbers[0], y: numbers[1] };
                        const p2 = { x: numbers[2], y: numbers[3] };
                        const p3 = { x: numbers[4], y: numbers[5] };
                        
                        for (let i = 1; i <= 16; i++) {
                            const t = i / 16;
                            points.push(this.cubicBezierPoint(t, p0, p1, p2, p3));
                        }
                        
                        currentX = numbers[4];
                        currentY = numbers[5];
                    }
                    break;
                case 'Q':
                    if (numbers.length >= 4) {
                        currentX = numbers[2];
                        currentY = numbers[3];
                        points.push({ x: currentX, y: currentY });
                    }
                    break;
            }
        }

        return points;
    }

    /**
     * 计算三次贝塞尔曲线上的点
     */
    private cubicBezierPoint(
        t: number,
        p0: {x: number, y: number},
        p1: {x: number, y: number},
        p2: {x: number, y: number},
        p3: {x: number, y: number}
    ): {x: number, y: number} {
        const t2 = t * t;
        const t3 = t2 * t;
        const mt = 1 - t;
        const mt2 = mt * mt;
        const mt3 = mt2 * mt;
        
        return {
            x: mt3 * p0.x + 3 * mt2 * t * p1.x + 3 * mt * t2 * p2.x + t3 * p3.x,
            y: mt3 * p0.y + 3 * mt2 * t * p1.y + 3 * mt * t2 * p2.y + t3 * p3.y
        };
    }

    /**
     * 解析 polygon/polyline 的 points 属性
     */
    private parsePolygonPoints(pointsData: string): Array<{x: number, y: number}> {
        const numbers = pointsData.match(/-?\d+\.?\d*/g)?.map(Number);
        if (!numbers || numbers.length < 4) return [];
        
        const points: Array<{x: number, y: number}> = [];
        for (let i = 0; i < numbers.length - 1; i += 2) {
            points.push({ x: numbers[i], y: numbers[i + 1] });
        }
        return points;
    }

    /**
     * 解析 circle 元素的边界点
     */
    private parseCirclePoints(circleTag: string): Array<{x: number, y: number}> | null {
        const cxMatch = circleTag.match(/\bcx\s*=\s*["']?(-?\d+\.?\d*)["']?/i);
        const cyMatch = circleTag.match(/\bcy\s*=\s*["']?(-?\d+\.?\d*)["']?/i);
        const rMatch = circleTag.match(/\br\s*=\s*["']?(-?\d+\.?\d*)["']?/i);
        
        const cx = cxMatch ? parseFloat(cxMatch[1]) : 0;
        const cy = cyMatch ? parseFloat(cyMatch[1]) : 0;
        const r = rMatch ? parseFloat(rMatch[1]) : 0;
        
        if (r <= 0) return null;
        
        // 返回圆的四个极值点
        return [
            { x: cx - r, y: cy },
            { x: cx + r, y: cy },
            { x: cx, y: cy - r },
            { x: cx, y: cy + r }
        ];
    }

    /**
     * 解析 ellipse 元素的边界点
     */
    private parseEllipsePoints(ellipseTag: string): Array<{x: number, y: number}> | null {
        const cxMatch = ellipseTag.match(/\bcx\s*=\s*["']?(-?\d+\.?\d*)["']?/i);
        const cyMatch = ellipseTag.match(/\bcy\s*=\s*["']?(-?\d+\.?\d*)["']?/i);
        const rxMatch = ellipseTag.match(/\brx\s*=\s*["']?(-?\d+\.?\d*)["']?/i);
        const ryMatch = ellipseTag.match(/\bry\s*=\s*["']?(-?\d+\.?\d*)["']?/i);
        
        const cx = cxMatch ? parseFloat(cxMatch[1]) : 0;
        const cy = cyMatch ? parseFloat(cyMatch[1]) : 0;
        const rx = rxMatch ? parseFloat(rxMatch[1]) : 0;
        const ry = ryMatch ? parseFloat(ryMatch[1]) : 0;
        
        if (rx <= 0 || ry <= 0) return null;
        
        // 返回椭圆的四个极值点
        return [
            { x: cx - rx, y: cy },
            { x: cx + rx, y: cy },
            { x: cx, y: cy - ry },
            { x: cx, y: cy + ry }
        ];
    }

    /**
     * 获取图片尺寸
     */
    private getImageSize(filePath: string): { width: number; height: number } {
        try {
            const buffer = fs.readFileSync(filePath);
            
            // PNG
            if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4E && buffer[3] === 0x47) {
                const width = buffer.readUInt32BE(16);
                const height = buffer.readUInt32BE(20);
                return { width, height };
            }
            
            // JPEG
            if (buffer[0] === 0xFF && buffer[1] === 0xD8) {
                let offset = 2;
                while (offset < buffer.length) {
                    if (buffer[offset] !== 0xFF) break;
                    const marker = buffer[offset + 1];
                    if (marker === 0xC0 || marker === 0xC2) {
                        const height = buffer.readUInt16BE(offset + 5);
                        const width = buffer.readUInt16BE(offset + 7);
                        return { width, height };
                    }
                    offset += 2 + buffer.readUInt16BE(offset + 2);
                }
            }
            
            // BMP
            if (buffer[0] === 0x42 && buffer[1] === 0x4D) {
                const width = buffer.readInt32LE(18);
                const height = Math.abs(buffer.readInt32LE(22)); // 高度可能为负（表示自上而下）
                return { width, height };
            }
            
            // GIF
            if (buffer[0] === 0x47 && buffer[1] === 0x49 && buffer[2] === 0x46) {
                const width = buffer.readUInt16LE(6);
                const height = buffer.readUInt16LE(8);
                return { width, height };
            }
            
            return { width: 100, height: 100 };
        } catch (error) {
            logger.error(`[AssetManager] 读取图片尺寸失败: ${error}`);
            return { width: 100, height: 100 };
        }
    }

    /**
     * 获取视频尺寸（异步）
     */
    private async getVideoSizeAsync(filePath: string): Promise<{ width: number; height: number }> {
        try {
            // 检查文件扩展名
            const ext = path.extname(filePath).toLowerCase();
            
            // 只处理 MP4 格式
            if (ext !== '.mp4') {
                logger.info(`[AssetManager] 非 MP4 格式视频，使用默认尺寸: ${ext}`);
                return { width: 320, height: 240 };
            }

            // 读取文件
            const buffer = fs.readFileSync(filePath);
            const arrayBuffer = buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);

            // 创建 MP4Box 文件对象
            const mp4boxfile = MP4Box.createFile();
            
            return new Promise((resolve) => {
                let resolved = false;

                // 设置回调
                mp4boxfile.onReady = (info: any) => {
                    if (!resolved) {
                        resolved = true;
                        if (info.videoTracks && info.videoTracks.length > 0) {
                            const track = info.videoTracks[0];
                            resolve({
                                width: Math.round(track.track_width) || 320,
                                height: Math.round(track.track_height) || 240
                            });
                        } else {
                            resolve({ width: 320, height: 240 });
                        }
                    }
                };

                mp4boxfile.onError = (e: any) => {
                    if (!resolved) {
                        resolved = true;
                        logger.warn(`[AssetManager] MP4Box 解析失败: ${e}`);
                        resolve({ width: 320, height: 240 });
                    }
                };

                // 添加 buffer（需要添加 fileStart 属性）
                const mp4Buffer = arrayBuffer as any;
                mp4Buffer.fileStart = 0;
                mp4boxfile.appendBuffer(mp4Buffer);
                mp4boxfile.flush();

                // 超时保护
                setTimeout(() => {
                    if (!resolved) {
                        resolved = true;
                        logger.warn(`[AssetManager] MP4Box 解析超时`);
                        resolve({ width: 320, height: 240 });
                    }
                }, 3000);
            });
        } catch (error) {
            logger.warn(`[AssetManager] 读取视频尺寸失败: ${error}`);
            return { width: 320, height: 240 };
        }
    }

    /**
     * 处理转换路径为 webview URI 的请求
     */
    public handleConvertPathToWebviewUri(relativePath: string, requestId: string, currentFilePath: string | undefined): void {
        try {
            if (!currentFilePath) {
                this._panel.webview.postMessage({
                    command: 'webviewUriConverted',
                    requestId,
                    uri: relativePath,
                    error: '没有文件路径'
                });
                return;
            }

            const projectRoot = ProjectUtils.findProjectRoot(currentFilePath);
            if (!projectRoot) {
                this._panel.webview.postMessage({
                    command: 'webviewUriConverted',
                    requestId,
                    uri: relativePath,
                    error: '未找到项目根目录'
                });
                return;
            }

            // 转换相对路径为绝对路径
            const absolutePath = path.join(projectRoot, relativePath);
            const webviewUri = this._panel.webview.asWebviewUri(vscode.Uri.file(absolutePath));

            this._panel.webview.postMessage({
                command: 'webviewUriConverted',
                requestId,
                uri: webviewUri.toString()
            });
        } catch (error) {
            this._panel.webview.postMessage({
                command: 'webviewUriConverted',
                requestId,
                uri: relativePath,
                error: error instanceof Error ? error.message : '转换失败'
            });
        }
    }

    /**
     * 检测字体是否支持指定文本中的所有字符
     * 通过解析 TTF/OTF 文件的 cmap 表获取支持的字符集
     */
    public async handleCheckFontGlyphs(
        fontPath: string,
        text: string,
        requestId: string,
        currentFilePath: string | undefined
    ): Promise<void> {
        try {
            if (!currentFilePath || !fontPath || !text) {
                this._panel.webview.postMessage({
                    command: 'fontGlyphCheckResult',
                    requestId,
                    supported: true,
                    missingChars: []
                });
                return;
            }

            const projectRoot = ProjectUtils.findProjectRoot(currentFilePath);
            if (!projectRoot) {
                this._panel.webview.postMessage({
                    command: 'fontGlyphCheckResult',
                    requestId,
                    supported: true,
                    missingChars: []
                });
                return;
            }

            // fontPath 格式为 /font/xxx.ttf，需要转换为 assets/font/xxx.ttf
            const absolutePath = path.join(projectRoot, 'assets', fontPath.replace(/^\//, ''));
            
            if (!fs.existsSync(absolutePath)) {
                logger.warn(`[字形检测] 字体文件不存在: ${absolutePath}`);
                this._panel.webview.postMessage({
                    command: 'fontGlyphCheckResult',
                    requestId,
                    supported: true,
                    missingChars: []
                });
                return;
            }

            // 解析字体文件获取支持的字符集
            const supportedChars = parseFontCmap(absolutePath);
            
            // 检测文本中哪些字符不被支持
            const uniqueChars = [...new Set(text)];
            const missingChars: string[] = [];
            
            for (const char of uniqueChars) {
                // 跳过空白字符
                if (/\s/.test(char)) continue;
                
                const codePoint = char.codePointAt(0);
                if (codePoint !== undefined && !supportedChars.has(codePoint)) {
                    missingChars.push(char);
                }
            }

            this._panel.webview.postMessage({
                command: 'fontGlyphCheckResult',
                requestId,
                supported: missingChars.length === 0,
                missingChars
            });
        } catch (error) {
            logger.error(`[字形检测] 检测失败: ${error}`);
            this._panel.webview.postMessage({
                command: 'fontGlyphCheckResult',
                requestId,
                supported: true,
                missingChars: []
            });
        }
    }

    /**
     * 统计「文本 + 手动字符集 + 自动 i18n 字符集」合并去重后的字符数、预估 font bin 大小，
     * 并检测这些字符在字体文件中是否缺失。
     * Webview callers send the already-merged characterSets array.
     * 复用 CharsetProcessor 字符集合并逻辑 + parseFontCmap cmap 解析。
     */
    public async handleGetGlyphStats(
        fontPath: string,
        text: string,
        characterSets: Array<{ type: string; value: string }>,
        fontSize: number,
        bpp: number,
        requestId: string,
        currentFilePath: string | undefined
    ): Promise<void> {
        try {
            // 1. 文本字符码点
            const codepointSet = new Set<number>();
            if (text) {
                for (const ch of text) {
                    const cp = ch.codePointAt(0);
                    if (cp !== undefined) {
                        codepointSet.add(cp);
                    }
                }
            }

            const projectRoot = currentFilePath
                ? ProjectUtils.findProjectRoot(currentFilePath)
                : undefined;

            // 2. 字符集来源码点（手动附加字符集 + 自动 i18n 字符集）
            // 逐条解析：跳过空值（新增的空行/正在输入的中间态），
            // 单条失败（如未填完整的 range）仅忽略该条，不影响其它条目，
            // 避免一条无效项导致整组字符集被丢弃。
            if (Array.isArray(characterSets) && characterSets.length > 0) {
                // file(cst)/codepage 的 value 可能是预置标识符（如 "GBK.cst"/"CP936"）
                // 或用户自定义的相对 projectRoot 路径。预置标识符先经
                // CharsetSourceResolver 还原为插件内绝对路径，自定义路径仍按 projectRoot 解析。
                const basePath = projectRoot || '';
                for (const source of characterSets) {
                    // 跳过空值条目
                    if (!source || !source.value || !String(source.value).trim()) {
                        continue;
                    }
                    try {
                        const resolved = CharsetSourceResolver.resolve(source as any);
                        const charsetCodepoints = CharsetProcessor.mergeCharacterSources(
                            [resolved] as any,
                            basePath
                        );
                        for (const cp of charsetCodepoints) {
                            codepointSet.add(cp);
                        }
                    } catch (e) {
                        logger.warn(
                            `[字形统计] 字符集条目解析失败，已跳过: ${JSON.stringify(source)} - ${e}`
                        );
                    }
                }
            }

            const allCodepoints = Array.from(codepointSet);
            const charCount = allCodepoints.length;

            // 3. 预估 font bin 大小（bitmap 粗估）
            const effFontSize = fontSize || 16;
            const effBpp = bpp || 4;
            const estimatedSizeKB = Math.round(
                (charCount * Math.ceil((effFontSize * effFontSize * effBpp) / 8)) / 1024
            );

            // 4. 缺字检测
            let missingChars: string[] = [];
            if (projectRoot && fontPath) {
                const absolutePath = path.join(projectRoot, 'assets', fontPath.replace(/^\//, ''));
                if (fs.existsSync(absolutePath)) {
                    const supportedChars = parseFontCmap(absolutePath);
                    missingChars = allCodepoints
                        .filter((cp) => !supportedChars.has(cp))
                        .map((cp) => String.fromCodePoint(cp))
                        .filter((c) => !/\s/.test(c)); // 跳过空白字符
                }
            }

            this._panel.webview.postMessage({
                command: 'glyphStatsResult',
                requestId,
                charCount,
                estimatedSizeKB,
                missingChars,
            });
        } catch (error) {
            logger.error(`[字形统计] 统计失败: ${error}`);
            this._panel.webview.postMessage({
                command: 'glyphStatsResult',
                requestId,
                charCount: 0,
                estimatedSizeKB: 0,
                missingChars: [],
            });
        }
    }

}
