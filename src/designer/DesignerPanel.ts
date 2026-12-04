import * as vscode from 'vscode';
import { logger } from '../utils/Logger';
import { HmlController } from '../hml/HmlController';
import { SaveManager } from './SaveManager';
import { AssetManager } from './AssetManager';
import { CodeGenerator } from '../services/CodeGenerator';
import { ComponentManager } from './ComponentManager';
import { FileManager } from './FileManager';
import { MessageHandler } from './MessageHandler';
import { CodeGenOptions } from '../codegen/ICodeGenerator';
import { WebviewContentProvider } from './WebviewContentProvider';
import { ProjectUtils } from '../utils/ProjectUtils';
import { CodeGenerationService } from '../services/CodeGenerationService';
import { PendingWriteRegistry } from './PendingWriteRegistry';
import { filterPanelsByProject } from './projectPanelFilter';
import type { HmlLoadPerformanceContext } from './HmlLoadPerformance';
import { performance } from 'perf_hooks';

/**
 * 设计器Webview面板管理类
 */
export class DesignerPanel {
    /** @deprecated Use panelRegistry instead for multi-file support */
    public static currentPanel: DesignerPanel | undefined;
    /**
     * 「规范化文件路径 → 面板」索引。
     * 键统一用 PendingWriteRegistry.normalizePathKey 规范化；由面板在
     * 创建/切换文件/dispose 时经 _syncPanelRegistry 自动维护。
     * 注：同一文件被分屏打开成多个自定义编辑器时后注册者覆盖前者（记录最近一个）。
     */
    private static panelRegistry: Map<string, DesignerPanel> = new Map();
    /** 本面板当前在 panelRegistry 中占用的键（规范化路径），无文件时为 undefined */
    private _registeredPathKey: string | undefined;

    private readonly _panel: vscode.WebviewPanel;
    private readonly _extensionUri: vscode.Uri;
    private readonly _context: vscode.ExtensionContext;
    private _disposables: vscode.Disposable[] = [];
    
    // Managers
    private readonly _hmlController: HmlController;
    private readonly _saveManager: SaveManager;
    private readonly _assetManager: AssetManager;
    private readonly _codeGenerator: CodeGenerator;
    private readonly _componentManager: ComponentManager;
    private readonly _fileManager: FileManager;
    private readonly _messageHandler: MessageHandler;
    private readonly _webviewContentProvider: WebviewContentProvider;
    /**
     * 获取当前的保存事务ID
     * @returns 当前事务ID（0表示没有正在进行的保存操作）
     */
    public getSaveTransactionId(): number {
        return this._saveManager.getCurrentTransactionId();
    }


    /**
     * 判断是否正在保存
     */
    public get isSaving(): boolean {
        return this._saveManager.isInTransaction();
    }

    /**
     * 获取当前打开指定文件的面板（路径经规范化比较）
     */
    public static getPanel(filePath: string): DesignerPanel | undefined {
        return DesignerPanel.panelRegistry.get(PendingWriteRegistry.normalizePathKey(filePath));
    }

    /**
     * 向同一项目下的其他设计器面板广播消息（排除 excludeFilePath 对应的发起面板）。
     * i18n/strings.json 是项目级文件，自写登记会让其他面板的 watcher 回灌被吞，需主动广播。
     */
    public static broadcastToProject(projectRoot: string, message: unknown, excludeFilePath?: string): void {
        const targets = filterPanelsByProject(
            DesignerPanel.panelRegistry.values(),
            panel => panel.currentFilePath,
            projectRoot,
            excludeFilePath
        );
        for (const panel of targets) {
            panel._panel.webview.postMessage(message);
        }
    }

    /**
     * 静态查询：此文件是否被某个设计器面板打开且有未保存改动（webview store 内存态）。
     * 供写事务（T10）前置校验使用——设计器编辑对 TextDocument dirty 检测不可见。
     */
    public static isFileOpenWithUnsavedChanges(filePath: string): boolean {
        const panel = DesignerPanel.getPanel(filePath);
        return !!panel && panel.hasUnsavedWebviewChanges;
    }

    /** 本面板 webview 是否有未保存改动（缓存自 dirtyStateChanged 消息） */
    public get hasUnsavedWebviewChanges(): boolean {
        return this._fileManager.hasUnsavedWebviewChanges;
    }

    /**
     * 宿主批量改写了若干 HML（如分辨率变化后同步视图尺寸）后，刷新打开这些文件的
     * 其他面板。写盘方的 watcher 回灌被登记表抑制，不显式刷新的话那些面板的内存态
     * 会停在旧内容上。有未保存改动的面板不覆盖，交给它自己的外部变更提示。
     */
    public static reloadPanelsForFiles(filePaths: string[]): void {
        for (const filePath of filePaths) {
            const panel = DesignerPanel.panelRegistry.get(PendingWriteRegistry.normalizePathKey(filePath));
            if (panel && !panel.hasUnsavedWebviewChanges) {
                // 从磁盘重读：这些文件是别的面板刚改写的，本面板内存里的文档已过期
                void panel._fileManager.reloadFromDisk();
            }
        }
    }

    /**
     * 让同项目所有面板把排队中的自动保存写出去。
     *
     * 宿主按磁盘内容批量改写 HML（如外部词条改动后同步 i18nKey）前必须调用：
     * 否则面板随后落盘的旧快照会把刚写好的引用改回去。
     */
    public static async flushPendingSavesForProject(projectRoot: string): Promise<void> {
        const panels = filterPanelsByProject(
            DesignerPanel.panelRegistry.values(),
            panel => panel.currentFilePath,
            projectRoot
        );
        await Promise.all(panels.map(panel =>
            panel.flushPendingSave().catch(error =>
                logger.warn(`[DesignerPanel] 刷新排队保存失败: ${error}`))));
    }

    /**
     * 导航写事务（T10）第 8 步的面板钩子。撤销历史已移到 webview 按文件在内存维护，
     * 写事务随后的 reloadAfterNavEdit → loadHml 会清空该历史；导航边编辑的回退
     * 由 NavEditService 自身的导航撤销栈负责，这里无需记录快照。
     */
    public pushNavUndoSnapshot(_content: string): void {
        // 有意留空
    }

    /**
     * 导航写事务（T10）写盘后同步本面板：watcher 回灌被登记表抑制，
     * 由写事务用落盘内容显式刷新（前置校验已保证本面板无未保存改动）。
     */
    public async reloadAfterNavEdit(content: string): Promise<void> {
        await this._fileManager.reloadFromContent(content);
    }

    /**
     * 维护「规范化文件路径 → 面板」索引：面板创建（带文件）/切换文件/dispose 时调用。
     * 传 undefined 表示本面板不再关联任何文件（新建空白文档或 dispose）。
     */
    private _syncPanelRegistry(filePath: string | undefined): void {
        const newKey = filePath ? PendingWriteRegistry.normalizePathKey(filePath) : undefined;
        if (this._registeredPathKey === newKey) {
            return;
        }
        // 只删除仍指向自己的旧条目（避免误删后来居上的其他面板）
        if (this._registeredPathKey && DesignerPanel.panelRegistry.get(this._registeredPathKey) === this) {
            DesignerPanel.panelRegistry.delete(this._registeredPathKey);
        }
        if (newKey) {
            DesignerPanel.panelRegistry.set(newKey, this);
        }
        this._registeredPathKey = newKey;
    }

    /**
     * 从 TextDocument 构造（用于 CustomTextEditorProvider）
     */
    public constructor(
        panel: vscode.WebviewPanel,
        context: vscode.ExtensionContext,
        document?: vscode.TextDocument,
        performanceContext?: HmlLoadPerformanceContext
    ) {
        this._panel = panel;
        this._extensionUri = context.extensionUri;
        this._context = context;
        
        // Initialize Core Controllers - each panel gets its own HmlController
        // to support multiple files being edited simultaneously
        this._hmlController = new HmlController();
        this._saveManager = new SaveManager(this._hmlController);
        
        // Initialize Managers
        this._assetManager = new AssetManager(panel, context.extensionUri);
        this._codeGenerator = new CodeGenerator();
        this._componentManager = new ComponentManager(panel, this._hmlController);
        this._fileManager = new FileManager(panel, this._hmlController, this._saveManager, performanceContext);
        
        // Initialize Message Handler
        this._messageHandler = new MessageHandler(
            panel,
            this._assetManager,
            this._codeGenerator,
            this._componentManager,
            this._fileManager,
            this._hmlController
        );

        // Initialize WebviewContentProvider
        this._webviewContentProvider = new WebviewContentProvider(context.extensionUri);
        
        // 文件路径变化（创建加载/另存为/新建空白）时维护「路径 → 面板」索引
        this._disposables.push(
            this._fileManager.onDidChangeFilePath(filePath => this._syncPanelRegistry(filePath))
        );

        // 本面板批量改写了其他 HML（同步视图尺寸 / 清入口标记）后，刷新打开这些文件的
        // 其他面板：写盘方的回灌已被登记表抑制，不主动刷新它们的内存态会停在旧内容上
        this._disposables.push(
            this._fileManager.onDidWriteOtherPanels(filePaths => DesignerPanel.reloadPanelsForFiles(filePaths))
        );

        // 如果有文档，设置文件路径
        if (document) {
            this._fileManager.currentFilePath = document.uri.fsPath;
        }

        // 监听文件管理器的标题更新事件
        this._fileManager.onDidUpdateTitle(title => {
            this._panel.title = title;
        });

        // 设置Webview内容
        const htmlStartedAt = performance.now();
        this._update();
        if (performanceContext) {
            performanceContext.metrics.htmlMs = performance.now() - htmlStartedAt;
            performanceContext.htmlCompletedAt = performance.now();
        }

        // 处理面板关闭事件
        this._panel.onDidDispose(() => {
            this.dispose();
        }, null, this._disposables);

        // 处理面板可见性变化
        // 注意：不再调用 _update()，避免每次切换标签页时重新设置 HTML 导致闪烁
        this._panel.onDidChangeViewState(
            () => {
                if (this._panel.visible) {
                    DesignerPanel.currentPanel = this;
                    // 面板重新获得焦点时，刷新其他文件的组件 ID 列表（跨文件命名去重）
                    this._fileManager.refreshOtherFileComponentIds();
                }
            },
            null,
            this._disposables
        );

        // 处理来自Webview的消息
        this._panel.webview.onDidReceiveMessage(
            message => this._messageHandler.handleMessage(message),
            null,
            this._disposables
        );
    }

    /**
     * 更新Webview内容
     */
    private _update(): void {
        const webview = this._panel.webview;
        this._panel.webview.html = this._webviewContentProvider.getHtmlForWebview(webview);
    }
    
    /**
     * 创建新的空白文档
     */
    public createNewDocument(): void {
        this._fileManager.createNewDocument();
    }

    /**
     * 从 TextDocument 加载内容（用于 CustomTextEditorProvider）
     */
    public async loadFromDocument(document: vscode.TextDocument): Promise<void> {
        await this._fileManager.loadFromDocument(document);
    }

    /**
     * 从文档更新内容（当文档在外部被修改时）
     */
    public async updateFromDocument(): Promise<void> {
        await this._fileManager.updateFromDocument();
    }

    /**
     * 生成代码
     */
    public async generateCode(): Promise<void> {
        await CodeGenerationService.generateFromFile(this._fileManager.currentFilePath, this._codeGenerator);
    }

    /**
     * 获取当前的HML文档
     */
    public get currentDocument() {
        return this._hmlController.currentDocument;
    }
    
    /**
     * 获取当前的文件路径
     */
    public get currentFilePath() {
        return this._fileManager.currentFilePath;
    }
    
    /**
     * 向Webview发送消息
     */
    public sendMessage(command: string, data?: any): void {
        this._panel.webview.postMessage({ command, ...data });
    }
    
    /**
     * 重新加载当前文档
     */
    public reloadCurrentDocument(): void {
        this._fileManager.reloadCurrentDocument();
    }
    
    /** 立即写出静默期内排队的设计器保存 */
    public flushPendingSave(): Promise<void> {
        return this._fileManager.flushPendingSave();
    }

    private _finalSave: Promise<void> = Promise.resolve();

    /** dispose 时最后一次写盘完成的 Promise（浏览器版据此再同步存储） */
    public get finalSave(): Promise<void> {
        return this._finalSave;
    }

    public dispose(): void {
        // 从「路径 → 面板」索引中移除自己
        this._syncPanelRegistry(undefined);
        DesignerPanel.currentPanel = undefined;

        // 写出静默期内尚未落盘的最后一次编辑
        this._finalSave = this._fileManager.disposeAndFlush();

        // 清理 project.json watcher
        this._fileManager.disposeProjectConfigWatcher();
        // 清理 i18n/strings.json watcher
        this._fileManager.disposeI18nCatalogWatcher();

        // 清理所有监听器
        this._disposables.forEach(d => d.dispose());

        // 清理保存管理器
        this._saveManager.dispose();

        // 清理消息处理器
        this._messageHandler.dispose();

        // 清理资源管理器
        this._assetManager.dispose();

        // 销毁面板
        this._panel.dispose();

        logger.info('[DesignerPanel] DesignerPanel 已销毁');
    }
}
