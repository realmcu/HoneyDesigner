import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import { logger } from '../utils/Logger';
import type { Component } from '../hml/types';
import { getSupportedEvents } from '../hml/eventTypes';
import type { EventType } from '../hml/eventTypes';
import { ProjectUtils } from '../utils/ProjectUtils';
import { HmlController } from '../hml/HmlController';
import { ProjectConfigLoader } from '../utils/ProjectConfigLoader';
import { SaveManager } from './SaveManager';
import { GuiVersionReader } from '../utils/GuiVersionReader';
import { createEmptyCatalog } from '../project-i18n/catalog';
import { loadProjectI18nCatalog, readProjectI18nCatalogFile, PROJECT_I18N_RELATIVE_PATH } from '../project-i18n/files';
import { loadSharedStyleLibrary } from '../shared/sharedStylesFile';
import { PendingWriteRegistry } from './PendingWriteRegistry';
import { decideWrite, buildConflictCopyPath, type WriteDecision } from './writeConflict';
import { ProjectI18nSyncService } from './ProjectI18nSyncService';
import { scanAllViews, scanAllHmlFiles, scanProjectHml, normalizeHmlFilePath, buildComponentIndex, scanHmlFilesRecursive, forEachDescendantControl } from './navGraphScanner';
import type { ProjectConfig } from '../common/ProjectConfig';
import type { HmlLoadPerformanceContext } from './HmlLoadPerformance';
import { measurePerformance } from './HmlLoadPerformance';
import { performance } from 'perf_hooks';

/** 自动保存的静默期：连续输入、方向键微调只在停顿后写一次盘 */
const SAVE_DEBOUNCE_MS = 300;

interface PendingDesignSave {
    /** webview 最新组件；undefined 表示显式保存当前文档 */
    components: Component[] | undefined;
    /** 收到保存请求时的 dirty 序号，写盘成功后据此决定是否清 dirty 缓存 */
    dirtySeq: number;
    /** 排队时的文件，切换文件后迟到的保存不能写进新文件 */
    filePath: string | undefined;
    /** Ctrl+S / 工具栏保存：总是写盘并在状态栏提示 */
    explicit: boolean;
    /**
     * webview 发出这次保存时其内容所处的内容版本。
     * 回执原样带回，webview 据此推进 persistedRevision——回执只能声明
     * 「这一版被写入」，不能声明「当前版本已保存」。
     */
    docRevision: number | undefined;
}

function viewSignature(components: Component[] | undefined): string {
    return (components || [])
        .filter(c => c.type === 'hg_view')
        .map(c => `${c.id}\u0000${c.name ?? ''}`)
        .join('\u0001');
}

// 视图跳转边（导航图数据模型）迁至 src/shared/navContract.ts 并改判别联合
// （评审 I6：control 可编辑 / timer 只读）。此处 re-export 保持既有 import 路径不变。
export type { ViewNavEdge } from '../shared/navContract';
import { splitViewKey, type ViewKey } from '../shared/navContract';

// 导航图扫描（边采集 / 跨文件 target 解析）纯逻辑抽至 ./navGraphScanner（评审 I8：
// vscode-free，可 jest fixtures 直测）。ViewNavNode 定义随之迁移，此处 re-export 保持既有引用。
export type { ViewNavNode } from './navGraphScanner';

/**
 * 单个 view 下可交互控件的枚举描述（T9 getViewControls）
 * 与 src/webview/types.ts 的 ViewControlInfo 保持同步。
 */
export interface ViewControlInfo {
    id: string;
    name: string;
    type: string;
    /** 该组件类型支持的事件（COMPONENT_SUPPORTED_EVENTS/DEFAULT_SUPPORTED_EVENTS） */
    supportedEvents: EventType[];
    /** 已配置 switchView action 的事件类型（新建跳转时据此禁用已占用事件） */
    occupiedSwitchViewEvents: EventType[];
    /** true = 该项是 view 自身（屏手势跳转），非后代控件 */
    sourceIsView: boolean;
}

/**
 * 文件管理器 - 处理文件的加载、保存和更新
 */
export class FileManager {
    private readonly _panel: vscode.WebviewPanel;
    private readonly _hmlController: HmlController;
    private readonly _saveManager: SaveManager;
    private readonly _performanceContext: HmlLoadPerformanceContext | undefined;
    private _filePath: string | undefined;
    /**
     * 本面板上一次写入 / 加载的 HML 内容（sha1）。两个用途：
     * 1. 文件内容未变时，面板之间的互相刷新（尺寸同步等）直接跳过，不靠正则式内容对比；
     * 2. 写盘冲突判定（见 writeConflict.ts）：磁盘还是这个 hash 才允许覆盖。
     */
    private _ownContentHash: string | undefined;

    /** 写盘冲突的待决询问；并发的多路保存共用同一次，避免弹多个框 */
    private _pendingWriteConflict: Promise<'overwritten' | 'reloaded' | 'kept'> | undefined;
    private _preparedFrontendComponents: {
        filePath: string;
        document: unknown;
        components: Component[];
    } | undefined;
    
    // 事件发射器
    private readonly _onDidUpdateTitle = new vscode.EventEmitter<string>();
    private readonly _onDidChangeFilePath = new vscode.EventEmitter<string | undefined>();

    /**
     * 宿主批量改写了若干 HML（同步视图尺寸、清入口标记），需要刷新打开这些文件的
     * 其他面板。由 DesignerPanel 订阅：FileManager 不认识面板，反过来订阅不会成环。
     */
    private readonly _onDidWriteOtherPanels = new vscode.EventEmitter<string[]>();
    public readonly onDidWriteOtherPanels = this._onDidWriteOtherPanels.event;

    // 事件
    public readonly onDidUpdateTitle = this._onDidUpdateTitle.event;
    /** 当前文件路径变化（面板创建加载 / 另存为 / 新建空白文档），DesignerPanel 据此维护路径→面板索引 */
    public readonly onDidChangeFilePath = this._onDidChangeFilePath.event;

    // webview（Zustand store）侧的未保存改动状态。
    // 设计器编辑只存在于 webview store 中、显式保存才落盘，对 TextDocument
    // dirty 检测不可见（设计文档约束 5），因此由 webview 在脏状态变化时发
    // dirtyStateChanged 消息、宿主在此缓存，供写事务前置校验查询。
    private _webviewDirty = false;
    // 单调递增序号：防止「保存进行中又产生新改动」时，保存成功回调把新改动的
    // dirty 标记误清掉（保存开始时记录序号，成功后仅在序号未变时清除）。
    private _webviewDirtySeq = 0;
    // 外部变更与未保存改动冲突时的进行中询问，避免多路监听重复弹框
    private _pendingReloadConfirm: Promise<boolean> | undefined;

    // 设计器自动保存合并：webview 每次编辑都会发 save，这里只保留最新一份组件，
    // 静默 SAVE_DEBOUNCE_MS 后写盘一次；读盘或依赖磁盘内容的操作前先 flushPendingSave
    private _pendingSave: PendingDesignSave | undefined;
    private _pendingSaveTimer: ReturnType<typeof setTimeout> | undefined;
    // 串行化写盘：flush 返回时，之前排队的写入都已完成
    private _saveChain: Promise<void> = Promise.resolve();
    // 上次推给 webview 的 hg_view id/name 签名，保存后只有它变化才重扫视图列表
    private _lastViewSignature: string | undefined;
    private _disposed = false;
    private readonly _onDidSaveDesign = new vscode.EventEmitter<{ written: boolean; viewsChanged: boolean }>();
    /** 设计器保存完成：written 表示确实写了盘，viewsChanged 表示本文件的 hg_view 列表有变化 */
    public readonly onDidSaveDesign = this._onDidSaveDesign.event;
    /** 上次提示过的同名 HML 集合；自动保存很频繁，冲突没变就不重复弹 */
    private _lastDesignNameConflict: string | undefined;

    // project.json 文件监听器
    private _projectConfigWatcher: vscode.FileSystemWatcher | undefined;

    // i18n/strings.json 文件监听器
    private _i18nCatalogWatcher: vscode.FileSystemWatcher | undefined;

    constructor(
        panel: vscode.WebviewPanel,
        hmlController: HmlController,
        saveManager: SaveManager,
        performanceContext?: HmlLoadPerformanceContext
    ) {
        this._panel = panel;
        this._hmlController = hmlController;
        this._saveManager = saveManager;
        this._performanceContext = performanceContext;
    }

    public recordWebviewReady(webviewMetrics?: Record<string, unknown>): void {
        if (this._performanceContext?.htmlCompletedAt === undefined) {
            return;
        }

        this._performanceContext.metrics.webviewBootMs =
            performance.now() - this._performanceContext.htmlCompletedAt;

        const metricNames = [
            'webviewResourceLoadMs',
            'webviewScriptLoadMs',
            'webviewScriptEvaluateMs',
            'webviewReactMountMs',
            'webviewReadyDispatchMs',
        ] as const;
        for (const name of metricNames) {
            const value = webviewMetrics?.[name];
            if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
                this._performanceContext.metrics[name] = value;
            }
        }
    }

    public recordProjectConfigDuration(durationMs: number): void {
        if (this._performanceContext) {
            this._performanceContext.metrics.projectConfigMs = durationMs;
        }
    }

    /**
     * 启动对 project.json 的监听，文件变化时自动推送新配置给前端
     */
    private _setupProjectConfigWatcher(filePath: string): void {
        // 清理旧的 watcher
        this._projectConfigWatcher?.dispose();

        const projectRoot = ProjectUtils.findProjectRoot(filePath);
        if (!projectRoot) { return; }

        const projectJsonPath = path.join(projectRoot, 'project.json');
        const pattern = new vscode.RelativePattern(projectRoot, 'project.json');
        this._projectConfigWatcher = vscode.workspace.createFileSystemWatcher(pattern);

        // 记录上一次的 resolution，用于判断是否变化
        let lastResolution: string | undefined;
        try {
            const initial = ProjectConfigLoader.loadConfig(filePath);
            lastResolution = initial?.resolution;
        } catch { /* ignore */ }

        const onChanged = () => {
            // 清除缓存，确保下次读取最新内容
            ProjectConfigLoader.clearCache();
            const newConfig = ProjectConfigLoader.loadConfig(filePath);
            if (newConfig) {
                logger.info(`[FileManager] project.json 变化，推送新配置给前端: ${projectJsonPath}`);
                this._panel.webview.postMessage({
                    command: 'updateProjectConfig',
                    projectConfig: newConfig
                });

                // 如果 resolution 发生变化，批量更新所有 HML 文件中的 hg_view 尺寸
                // （含当前文件，统一由后端落盘，不再依赖前端 save）
                if (newConfig.resolution && newConfig.resolution !== lastResolution) {
                    lastResolution = newConfig.resolution;
                    void this._syncAllViewSizes(filePath, newConfig.resolution).catch(err =>
                        logger.warn(`[FileManager] 同步 hg_view 尺寸失败: ${err}`));
                }
            }
        };

        this._projectConfigWatcher.onDidChange(onChanged);
        this._projectConfigWatcher.onDidCreate(onChanged);
    }

    /**
     * 启动对 i18n/strings.json 的监听，文件在 webview 之外被改动时（例如 Agent 直接写盘、
     * git 操作、手工编辑）自动推送最新 catalog 给前端，避免前端内存里的旧 catalog 在下一次
     * 保存时把外部改动整份覆盖掉。
     */
    private _setupI18nCatalogWatcher(filePath: string): void {
        // 清理旧的 watcher
        this._i18nCatalogWatcher?.dispose();

        const projectRoot = ProjectUtils.findProjectRoot(filePath);
        if (!projectRoot) { return; }

        const catalogPath = path.join(projectRoot, PROJECT_I18N_RELATIVE_PATH);
        const pattern = new vscode.RelativePattern(projectRoot, 'i18n/strings.json');
        this._i18nCatalogWatcher = vscode.workspace.createFileSystemWatcher(pattern);

        const onChanged = () => {
            // 命中「预期写入登记」：本次磁盘变化是 MessageHandler 保存 catalog 时自己写入的，
            // 跳过重推（webview 已经在保存发起时就有最新数据了）。若登记之后磁盘又被外部方
            // 改写（hash 不一致），consumeIfPending 会照常放行，不会吞掉外部改动。
            if (PendingWriteRegistry.getInstance().consumeIfPending(catalogPath)) {
                logger.debug(`[FileManager] i18n/strings.json: 命中预期写入登记，跳过本次重推: ${catalogPath}`);
                return;
            }

            const read = readProjectI18nCatalogFile(projectRoot);
            if (read.exists && !read.catalog) {
                // JSON 非法时绝不能推空 catalog：表格会被清空，随后任何一次表格编辑
                // 都会把空目录整份写回，用户词条随之丢失。保持上一份并提示。
                ProjectI18nSyncService.reportInvalidCatalog(projectRoot, read.error, read.contentHash);
                return;
            }

            // 文件被删除（如切到没有 i18n 的分支）属于合法外部状态，按空目录下发
            const catalog = read.catalog ?? createEmptyCatalog('en-US');
            logger.info(`[FileManager] i18n/strings.json 外部变化，推送新 catalog 给前端: ${catalogPath}`);
            // 外部改动的 key 删除/改名要对账到 HML 的 i18nKey 引用上，否则残留引用
            // 会以「悬空词条」的形式继续出现在多语言表格里
            const reconcile = ProjectI18nSyncService.handleExternalCatalogChange(
                projectRoot, catalog, read.contentHash);
            if (reconcile) {
                void reconcile.then((result) => {
                    if (result.components > 0) {
                        // HML 改写完成后引用关系已变，让打开着的多语言表格重算索引
                        const { DesignerPanel } = require('./DesignerPanel') as typeof import('./DesignerPanel');
                        DesignerPanel.broadcastToProject(projectRoot, { command: 'refreshProjectI18nIndex' });
                    }
                });
            }

            // 复用 saveProjectI18nCatalog 保存成功后的回显消息：前端只会 setProjectI18nCatalog（纯本地
            // 状态更新），不会触发二次保存，不会和这次外部改动形成回环。
            this._panel.webview.postMessage({
                command: 'projectI18nCatalogSaved',
                projectI18nCatalog: catalog,
                projectI18nCatalogRevision: ProjectI18nSyncService.rememberCatalog(projectRoot, catalog),
            });
        };

        this._i18nCatalogWatcher.onDidChange(onChanged);
        this._i18nCatalogWatcher.onDidCreate(onChanged);
    }

    /**
     * 批量更新项目所有 HML 文件中 hg_view 的尺寸
     */
    private async _syncAllViewSizes(currentFilePath: string, resolution: string): Promise<void> {
        const { width, height } = ProjectUtils.parseResolution(resolution);
        if (!width || !height) { return; }

        const hmlFiles = scanAllHmlFiles(currentFilePath);
        logger.info(`[FileManager] 同步 hg_view 尺寸 ${width}x${height}，共 ${hmlFiles.length} 个 HML 文件`);
        /** 本次实际改写的文件；写完后要主动通知打开这些文件的其他面板 */
        const writtenFiles: string[] = [];

        for (const hmlFile of hmlFiles) {
            try {
                const content = fs.readFileSync(hmlFile.path, 'utf-8');
                const controller = new HmlController();
                const doc = controller.parseContent(content, hmlFile.path);

                // 找到所有 hg_view 并更新尺寸
                const views = doc.view?.components?.filter((c: any) => c.type === 'hg_view') || [];
                if (views.length === 0) { continue; }

                let changed = false;
                for (const view of views) {
                    if (view.position.width !== width || view.position.height !== height) {
                        view.position.width = width;
                        view.position.height = height;
                        changed = true;
                    }
                }

                if (!changed) { continue; }

                const newContent = controller.serializeDocument();

                // 当前文件在 VSCode 中有活跃的 TextDocument，必须通过 TextDocument API 写入，
                // 否则磁盘与文档版本不同步会触发 "content is newer" 冲突（参见 _writeViaTextDocument）。
                // 其余文件没有本面板的活跃文档（可能被其他面板打开，但本面板改的是文件本身），
                // 走同一个写盘通道：登记预期写入，各面板 watcher 才不会被自己的写入触发回灌。
                if (path.resolve(hmlFile.path) === path.resolve(currentFilePath)) {
                    await this._writeViaTextDocument(hmlFile.path, newContent);
                } else {
                    this.writeOtherPanelHml(hmlFile.path, newContent);
                }
                writtenFiles.push(hmlFile.path);
                logger.info(`[FileManager] 已更新 hg_view 尺寸: ${hmlFile.path}`);
            } catch (err) {
                logger.warn(`[FileManager] 更新 hg_view 尺寸失败 ${hmlFile.path}: ${err}`);
            }
        }

        // 写盘对各面板的 watcher 回灌已被登记表抑制，改由这里显式刷新：
        // 打开这些文件的其它面板重新加载，否则它们的内存态与磁盘不一致
        this.notifyOtherPanelsWritten(writtenFiles);
    }

    /**
     * 释放 project.json watcher
     */
    public disposeProjectConfigWatcher(): void {
        this._projectConfigWatcher?.dispose();
        this._projectConfigWatcher = undefined;
    }

    /**
     * 释放 i18n/strings.json watcher
     */
    public disposeI18nCatalogWatcher(): void {
        this._i18nCatalogWatcher?.dispose();
        this._i18nCatalogWatcher = undefined;
    }

    public get currentFilePath(): string | undefined {
        return this._filePath;
    }

    public set currentFilePath(path: string | undefined) {
        this._setFilePath(path);
    }

    /**
     * 统一的文件路径赋值入口：路径变化时触发 onDidChangeFilePath
     * （所有 _filePath 赋值必须经此，保证面板路径索引不漏更新）
     */
    private _setFilePath(filePath: string | undefined): void {
        if (this._filePath === filePath) {
            return;
        }
        this._preparedFrontendComponents = undefined;
        this._filePath = filePath;
        this._onDidChangeFilePath.fire(filePath);
    }

    private _prepareFrontendComponents(hmlDocument: unknown): Component[] {
        const filePath = this._filePath;
        const cached = this._preparedFrontendComponents;
        if (filePath && cached && cached.filePath === filePath && cached.document === hmlDocument) {
            return cached.components;
        }

        const components = this._hmlController.prepareComponentsForFrontend(hmlDocument as Parameters<HmlController['prepareComponentsForFrontend']>[0]);
        if (this._performanceContext) {
            this._performanceContext.metrics.prepareFrontendCalls =
                (this._performanceContext.metrics.prepareFrontendCalls || 0) + 1;
        }
        if (filePath) {
            this._preparedFrontendComponents = { filePath, document: hmlDocument, components };
        }
        return components;
    }

    /** webview 是否有未保存改动（缓存自 dirtyStateChanged 消息） */
    public get hasUnsavedWebviewChanges(): boolean {
        return this._webviewDirty;
    }

    /** 由 MessageHandler 在收到 dirtyStateChanged 消息时调用 */
    public setWebviewDirty(dirty: boolean): void {
        if (dirty) {
            this._webviewDirty = true;
            this._webviewDirtySeq++;
        } else {
            this._webviewDirty = false;
        }
        logger.debug(`[FileManager] webview dirty 状态: ${this._webviewDirty} (seq=${this._webviewDirtySeq})`);
    }

    /** 当前 dirty 序号（保存开始前记录，配合 clearWebviewDirtyIfUnchanged 使用） */
    public get webviewDirtySeq(): number {
        return this._webviewDirtySeq;
    }

    /**
     * 保存成功后清除 webview dirty 缓存——仅在保存期间没有新改动到达
     * （dirty 序号未变）时清除，防止把保存内容之外的新改动标记误清
     */
    public clearWebviewDirtyIfUnchanged(seqAtSaveStart: number): void {
        if (this._webviewDirtySeq === seqAtSaveStart) {
            this._webviewDirty = false;
        }
    }

    /** 设计器自动保存：合并到 SAVE_DEBOUNCE_MS 静默期后写盘一次 */
    public queueDesignSave(components: Component[], docRevision?: number): void {
        this._pendingSave = {
            components,
            dirtySeq: this._webviewDirtySeq,
            filePath: this._filePath,
            explicit: this._pendingSave?.explicit ?? false,
            docRevision,
        };
        this._clearPendingSaveTimer();
        this._pendingSaveTimer = setTimeout(() => {
            this._pendingSaveTimer = undefined;
            void this.flushPendingSave();
        }, SAVE_DEBOUNCE_MS);
    }

    /** Ctrl+S / 工具栏保存：立即写盘（有排队内容则写排队内容） */
    public async saveNow(docRevision?: number): Promise<void> {
        if (this._pendingSave) {
            this._pendingSave.explicit = true;
            // 不覆盖排队项的 docRevision：它和该排队项的 components 是同一次请求
            // 产生的，随后要写的就是那份内容。换成这次显式请求的版本会让回执
            // 声明的版本高于实际写入的内容。
        } else {
            this._pendingSave = {
                components: undefined,
                dirtySeq: this._webviewDirtySeq,
                filePath: this._filePath,
                explicit: true,
                docRevision,
            };
        }
        await this.flushPendingSave();
    }

    /** 立即写出排队的保存，并等待之前的写盘全部完成 */
    public flushPendingSave(): Promise<void> {
        this._clearPendingSaveTimer();
        const pending = this._pendingSave;
        this._pendingSave = undefined;
        if (pending) {
            this._saveChain = this._saveChain.then(() => this._writeDesign(pending));
        }
        return this._saveChain;
    }

    /** 丢弃排队的保存（磁盘内容即将覆盖设计器状态时调用） */
    public discardPendingSave(): void {
        this._clearPendingSaveTimer();
        if (this._pendingSave) {
            logger.info('[FileManager] 丢弃未写盘的设计器保存');
        }
        this._pendingSave = undefined;
    }

    /** 面板关闭：写出排队的保存，之后不再向 webview 发消息 */
    public disposeAndFlush(): Promise<void> {
        this._disposed = true;
        const done = this.flushPendingSave();
        return done.finally(() => {
            this._onDidSaveDesign.dispose();
            this._onDidWriteOtherPanels.dispose();
        });
    }

    private _clearPendingSaveTimer(): void {
        if (this._pendingSaveTimer) {
            clearTimeout(this._pendingSaveTimer);
            this._pendingSaveTimer = undefined;
        }
    }

    private _postToWebview(message: unknown): void {
        if (this._disposed) {
            return;
        }
        void Promise.resolve(this._panel.webview.postMessage(message)).catch(() => undefined);
    }

    private async _writeDesign(pending: PendingDesignSave): Promise<void> {
        if (pending.filePath !== this._filePath) {
            logger.warn(`[FileManager] 文件已切换，丢弃迟到的保存: ${pending.filePath}`);
            return;
        }
        try {
            if (pending.components) {
                try {
                    this._hmlController.updateFromFrontendComponents(pending.components);
                } catch (syncErr) {
                    logger.warn(`[FileManager] 前端组件同步失败: ${syncErr}`);
                }
            }
            const content = this._hmlController.serializeDocument();

            // 自动保存内容与磁盘一致（例如撤销回到已保存状态）时不写盘，
            // 也就不会触发 watcher、视图重扫和代码生成
            let unchanged = false;
            if (!pending.explicit && this._filePath) {
                try {
                    unchanged = fs.readFileSync(this._filePath, 'utf-8') === content;
                } catch {
                    // 文件不存在时照常写入
                }
            }

            const result = unchanged ? 'unchanged' as const : await this._saveHmlDetailed(content);
            const saved = result === 'saved' || result === 'unchanged';
            if (saved) {
                // 保存期间 webview 又报新改动（seq 变化）时不清 dirty 缓存：新改动不在本次落盘内容中
                this.clearWebviewDirtyIfUnchanged(pending.dirtySeq);
                // 回执带回「实际写入的版本」，不是 webview 收到回执时的当前版本。
                // 保存窗口内的新编辑已使 docRevision 前进，回执若声称当前版本已保存就是误报。
                this._postToWebview({ command: 'hmlSaved', docRevision: pending.docRevision });
                if (pending.explicit && this._filePath && !this._disposed) {
                    vscode.window.setStatusBarMessage(
                        vscode.l10n.t('Design saved to {0}', path.basename(this._filePath)), 3000);
                }
                this.warnDuplicateDesignName(pending.explicit);
            } else if (result === 'reloaded') {
                // 用户在冲突里选择加载外部版本：磁盘内容已经推给 webview（loadHml 会复位
                // dirty），这里不能再回 hmlSaveFailed——那会把刚同步好的状态标回未保存
                logger.info('[FileManager] 冲突处理：已加载外部版本，不回保存失败回执');
            } else {
                // webview 发 save 时已乐观复位本地 isDirty，必须回执让它置回
                this._postToWebview({ command: 'hmlSaveFailed', docRevision: pending.docRevision });
            }

            const signature = viewSignature(this._hmlController.currentDocument?.view?.components);
            const viewsChanged = signature !== this._lastViewSignature;
            this._lastViewSignature = signature;
            if (!this._disposed) {
                this._onDidSaveDesign.fire({ written: saved && !unchanged, viewsChanged });
            }
        } catch (error) {
            logger.error(`[FileManager] 写出设计器保存失败: ${error}`);
            this._postToWebview({ command: 'hmlSaveFailed', docRevision: pending.docRevision });
        }
    }

    /**
     * 检查 ui/ 下是否有同名 HML（不同子目录）。设计名是生成的 C 文件名前缀，
     * 同名文件会互相覆盖 *_ui.c / *_callbacks.c，编译时才暴露太晚，打开和保存时就提示。
     * Windows 文件名不区分大小写，Home.hml 与 home.hml 也会写到同一个文件。
     *
     * @param force 为 true 时冲突没变也提示（打开文件、显式保存）；自动保存只在冲突变化时提示
     */
    public warnDuplicateDesignName(force: boolean): void {
        if (!this._filePath || this._disposed) {
            return;
        }
        const projectRoot = ProjectUtils.findProjectRoot(this._filePath);
        if (!projectRoot) {
            return;
        }
        let conflicts: string[];
        try {
            const designName = path.basename(this._filePath, '.hml').toLowerCase();
            const currentNorm = normalizeHmlFilePath(this._filePath);
            conflicts = scanHmlFilesRecursive(ProjectUtils.getUiDir(projectRoot), projectRoot)
                .filter(file => path.basename(file.name, '.hml').toLowerCase() === designName
                    && normalizeHmlFilePath(file.path) !== currentNorm)
                .map(file => file.relativePath.split(path.sep).join('/'));
        } catch (error) {
            logger.warn(`[FileManager] 检查同名 HML 失败: ${error}`);
            return;
        }

        const signature = conflicts.join('\n');
        if (!force && signature === this._lastDesignNameConflict) {
            return;
        }
        this._lastDesignNameConflict = signature;
        if (conflicts.length === 0) {
            return;
        }
        void vscode.window.showWarningMessage(vscode.l10n.t(
            'Another design file has the same name as {0}: {1}. Both would generate the same C files; rename one of them.',
            path.basename(this._filePath), conflicts.join(', ')));
    }

    /**
     * 刷新其他 HML 文件的组件 ID 列表并发送给前端
     * 当面板重新获得焦点时调用，确保跨文件命名去重数据是最新的
     */
    public async refreshOtherFileComponentIds(): Promise<void> {
        if (!this._filePath) return;
        try {
            const scanResult = await scanProjectHml(this._filePath);
            const currentNorm = normalizeHmlFilePath(this._filePath);
            const otherFileComponentIds = [...scanResult.componentIdsByFile.entries()]
                .filter(([filePath]) => filePath !== currentNorm)
                .flatMap(([, componentIds]) => componentIds);
            logger.debug(`[FileManager] 刷新跨文件组件 ID: ${otherFileComponentIds.length} 个`);
            this._panel.webview.postMessage({
                command: 'updateOtherFileComponentIds',
                otherFileComponentIds
            });
        } catch (error) {
            logger.warn(`[FileManager] 刷新跨文件组件 ID 失败: ${error}`);
        }
    }
    
    /**
     * 重新扫描所有视图并更新前端
     * 在保存文件后调用，确保跳转界面的视图列表是最新的
     */
    public async updateAllViewsToFrontend(): Promise<void> {
        if (!this._filePath) return;
        try {
            const allViews = await scanAllViews(this._filePath);
            const allHmlFiles = scanAllHmlFiles(this._filePath);
            logger.debug(`[FileManager] 更新视图列表: ${allViews.length} 个视图, ${allHmlFiles.length} 个文件`);
            if (this._disposed) {
                return;
            }
            this._panel.webview.postMessage({
                command: 'updateAllViews',
                allViews,
                allHmlFiles
            });
        } catch (error) {
            logger.warn(`[FileManager] 更新视图列表失败: ${error}`);
        }
    }
    
    /**
     * 用磁盘上的新内容同步本面板（导航写事务 T10 写盘后调用）。
     * 面板 watcher 回灌已被 PendingWriteRegistry 抑制，由写事务显式同步：
     * 解析新内容 → 推 loadHml；同时更新快照。
     *
     * 这里刻意不清 webview dirty 缓存。两个调用方都已保证进入时面板干净，
     * 清除是 no-op；而重推期间若有新编辑到达（seq 递增），这次清除会抹掉它的
     * true，使面板看不出未保存改动——不要为了「对称」把它加回来。
     */
    public async reloadFromContent(content: string): Promise<void> {
        if (!this._filePath) {
            return;
        }
        this.discardPendingSave();
        this._hmlController.parseContent(content, this._filePath, this.loadStyleLibrary());
        // 内容来自磁盘（导航写事务刚写下的，或冲突处理里加载的外部版本）
        this._ownContentHash = PendingWriteRegistry.hashContent(content);
        await this.reloadCurrentDocument();
    }

    /**
     * 宿主批量改写后从磁盘重新同步本面板（其他面板写盘时走这里）。
     * 与 updateFromDocument 的区别：不做登记表 / watcher 判定，直接以磁盘为准，
     * 调用方负责确认本面板没有未保存改动。
     */
    public async reloadFromDisk(): Promise<void> {
        if (!this._filePath) {
            return;
        }
        try {
            const content = fs.readFileSync(this._filePath, 'utf-8');
            if (!content || !content.includes('<hml')) {
                return;
            }
            logger.info(`[FileManager] 按磁盘内容重新同步面板: ${this._filePath}`);
            await this.reloadFromContent(content);
        } catch (error) {
            logger.warn(`[FileManager] 从磁盘重新同步失败 ${this._filePath}: ${error}`);
        }
    }

    /**
     * 写入一份不是本面板编辑产生的 HML（如其他面板改了分辨率后同步视图尺寸）。
     * 同一个通道：登记预期写入再写盘，各面板 watcher 才不会把它当成外部改动回灌。
     * 写完一批后调用方要调 notifyOtherPanelsWritten()，让打开这些文件的面板重新加载。
     */
    public writeOtherPanelHml(filePath: string, content: string): void {
        PendingWriteRegistry.getInstance().register(filePath, PendingWriteRegistry.hashContent(content));
        try {
            fs.writeFileSync(filePath, content, 'utf-8');
        } catch (error) {
            PendingWriteRegistry.getInstance().unregister(filePath);
            throw error;
        }
    }

    /** 通知打开了这些文件的其他面板从磁盘重新加载 */
    public notifyOtherPanelsWritten(filePaths: string[]): void {
        if (filePaths.length > 0) {
            this._onDidWriteOtherPanels.fire(filePaths);
        }
    }

    /**
     * 通过 VSCode TextDocument API 写入文件
     * 使用 WorkspaceEdit + document.save() 替代直接 fs.writeFileSync()
     * 防止 TextDocument 版本与磁盘文件不同步导致的 "content is newer" 冲突
     */
    private async _writeViaTextDocument(filePath: string, content: string): Promise<void> {
        const transactionId = this._saveManager.beginTransaction(filePath, content);
        PendingWriteRegistry.getInstance().register(filePath, PendingWriteRegistry.hashContent(content));
        try {
            const uri = vscode.Uri.file(filePath);
            const doc = await vscode.workspace.openTextDocument(uri);
            const wsEdit = new vscode.WorkspaceEdit();
            wsEdit.replace(uri, new vscode.Range(
                doc.positionAt(0),
                doc.positionAt(doc.getText().length)
            ), content);
            await vscode.workspace.applyEdit(wsEdit);
            await doc.save();
        } catch (error) {
            PendingWriteRegistry.getInstance().unregister(filePath);
            throw error;
        } finally {
            this._saveManager.endTransaction();
        }
    }
    
    /**
     * 加载文件
     */

    // scanHmlFilesRecursive / scanAllHmlFiles / scanAllViews / buildComponentIndex 已抽至
    // ./navGraphScanner（评审 I8，vscode-free 可直测），本类改为直接调用导入的纯函数。

    /**
     * 给定 viewKey（relPath#viewId），返回该 view 下（剪枝到嵌套子屏前）
     * 可交互控件列表（含 view 自身，sourceIsView 语义 = 屏手势跳转）。
     * 复用 T2 scanAllViews 的 id→component / parent→children[] 索引遍历逻辑。
     * 找不到项目根目录 / 文件 / view 时返回 null。
     */
    public async getViewControls(viewKey: ViewKey): Promise<ViewControlInfo[] | null> {
        if (!this._filePath) {
            return null;
        }
        const projectRoot = ProjectUtils.findProjectRoot(this._filePath);
        if (!projectRoot) {
            return null;
        }

        const parts = splitViewKey(viewKey);
        if (!parts) {
            logger.warn(`[FileManager] getViewControls: 非法 viewKey（缺少 # 或某侧为空）: ${viewKey}`);
            return null;
        }
        const { fileRelative, viewId } = parts;

        const absPath = path.join(projectRoot, ...fileRelative.split('/'));

        let components: Component[];
        try {
            const content = fs.readFileSync(absPath, 'utf-8');
            const tempController = new HmlController();
            const doc = tempController.parseContent(content, absPath);
            components = doc.view?.components || [];
        } catch (err) {
            logger.warn(`[FileManager] getViewControls: 读取/解析 ${absPath} 失败: ${err}`);
            return null;
        }

        const { byId, childrenOf } = buildComponentIndex(components);
        const viewComp = byId.get(viewId);
        if (!viewComp || viewComp.type !== 'hg_view') {
            logger.warn(`[FileManager] getViewControls: 未找到 view ${viewKey}`);
            return null;
        }

        const result: ViewControlInfo[] = [this._describeControl(viewComp, true)];

        // 后代控件，遇嵌套 hg_view 剪枝（子屏控件不属于本屏）
        forEachDescendantControl(viewComp, childrenOf, child => {
            result.push(this._describeControl(child, false));
        });

        return result;
    }

    /**
     * 构造单个控件的枚举描述：支持事件（COMPONENT_SUPPORTED_EVENTS/DEFAULT_SUPPORTED_EVENTS）
     * + 已配置 switchView action 的事件类型列表（occupiedSwitchViewEvents）
     */
    private _describeControl(comp: Component, sourceIsView: boolean): ViewControlInfo {
        const supportedEvents = getSupportedEvents(comp.type);
        const occupiedSet = new Set<EventType>();
        for (const eventConfig of comp.eventConfigs || []) {
            const hasSwitchView = (eventConfig.actions || []).some(action => action.type === 'switchView');
            if (hasSwitchView) {
                occupiedSet.add(eventConfig.type);
            }
        }
        return {
            id: comp.id,
            name: comp.name || comp.id,
            type: comp.type,
            supportedEvents,
            occupiedSwitchViewEvents: [...occupiedSet],
            sourceIsView,
        };
    }

    // _collectComponentSwitchViewEdges / _buildNavEdge 已抽至 ./navGraphScanner（评审 I8）。

    /**
     * 创建新的空白文档
     */
    public createNewDocument(): void {
        try {
            // 创建新的HML文档
            const document = this._hmlController.createNewDocument();

            // 序列化文档为字符串
            const hmlContent = this._hmlController.serializeDocument();
            
            // 为前端准备组件数据
            const frontendComponents = this._hmlController.prepareComponentsForFrontend(document);

            // 使用统一的配置加载器
            const projectConfig = ProjectConfigLoader.loadConfig();
            const designerConfig = ProjectConfigLoader.getDesignerConfig(projectConfig);
            const projectI18nCatalog = createEmptyCatalog('en-US');
            
            // 发送HML内容和配置到Webview
            this._panel.webview.postMessage({
                command: 'loadHml',
                content: hmlContent,
                document: {
                    ...document,
                    view: {
                        ...document.view,
                        components: frontendComponents
                    }
                },
                components: frontendComponents,
                projectConfig: projectConfig,
                projectI18nCatalog: projectI18nCatalog,
                previewLocale: projectI18nCatalog.activeLocale || projectI18nCatalog.defaultLocale,
                designerConfig: designerConfig
            });

            // 更新面板标题
            this._onDidUpdateTitle.fire('HoneyDesigner - 未命名');
            this._setFilePath(undefined);

        } catch (error) {
            logger.error(`创建新文档失败: ${error}`);
            vscode.window.showErrorMessage(vscode.l10n.t('Failed to create new document: {0}', error instanceof Error ? error.message : vscode.l10n.t('Unknown error')));
        }
    }

    /**
     * 从 TextDocument 加载内容（CustomTextEditorProvider 入口）
     * 不立即发送，等待前端 ready 消息后由 reloadCurrentDocument() 发送
     */
    public async loadFromDocument(document: vscode.TextDocument): Promise<void> {
        this._setFilePath(document.uri.fsPath);
        // 磁盘内容将覆盖设计器状态，排队中的旧保存不能再写回
        this.discardPendingSave();

        // 即将把磁盘内容推给 webview（loadHml），store 将与磁盘同步；
        // webview 应用后也会回发 dirtyStateChanged(false)，此处先行清除避免陈旧 true
        this.setWebviewDirty(false);

        logger.info(`[FileManager] loadFromDocument: 开始加载文件 ${this._filePath}`);

        try {
            const currentParseStartedAt = performance.now();
            let content = document.getText();

            // 防御性检查：如果内容为空或缺少 <hml> 根元素，尝试从磁盘重新读取
            if (!content || !content.includes('<hml')) {
                logger.warn(`[FileManager] TextDocument 内容异常（长度=${content.length}），尝试从磁盘重新读取`);
                const fs = require('fs');
                for (let retry = 0; retry < 3; retry++) {
                    const waitMs = 300 * (retry + 1);
                    await new Promise(resolve => setTimeout(resolve, waitMs));
                    if (this._performanceContext) {
                        this._performanceContext.metrics.retryWaitMs =
                            (this._performanceContext.metrics.retryWaitMs || 0) + waitMs;
                    }
                    try {
                        const diskContent = fs.readFileSync(this._filePath, 'utf-8');
                        if (this._performanceContext) {
                            this._performanceContext.metrics.hmlReads =
                                (this._performanceContext.metrics.hmlReads || 0) + 1;
                        }
                        if (diskContent && diskContent.includes('<hml')) {
                            logger.info(`[FileManager] 磁盘读取成功（重试 ${retry + 1} 次），内容长度=${diskContent.length}`);
                            content = diskContent;
                            break;
                        }
                        logger.warn(`[FileManager] 磁盘内容仍然异常（重试 ${retry + 1}），长度=${diskContent?.length || 0}`);
                    } catch (readErr) {
                        logger.warn(`[FileManager] 磁盘读取失败（重试 ${retry + 1}）: ${readErr}`);
                    }
                }
            }

            // 解析文档内容（必须传文件路径：无 id 组件的 fallback id 以 basename 为种子，
            // 不传则设计器画布拿到无种子 id（hg_view_auto_0），保存即永久落盘且跨文件撞车，
            // 与 scanAllViews/codegen 对同一文件解析出的带种子 id 不一致）
            // 同时展开共享样式：标签上只存 styleName 与覆盖值，不传样式库画布就只能画出默认外观
            const parseResult = measurePerformance(() =>
                this._hmlController.parseContent(content, this._filePath, this.loadStyleLibrary())
            );
            const hmlDocument = parseResult.value;
            if (this._performanceContext) {
                this._performanceContext.metrics.hmlParses =
                    (this._performanceContext.metrics.hmlParses || 0) + 1;
            }
            logger.info(`[FileManager] 解析完成，获得 ${hmlDocument.view?.components?.length || 0} 个组件`);
            // 记下加载时的磁盘内容：既是「面板已知内容」，也是写盘冲突判定的 baseline
            this._ownContentHash = PendingWriteRegistry.hashContent(content);

            // 为前端准备组件数据（预处理，等待 ready 消息后发送）
            const frontendComponents = this._prepareFrontendComponents(hmlDocument);
            if (this._performanceContext) {
                this._performanceContext.metrics.currentParseMs = performance.now() - currentParseStartedAt;
            }
            logger.info(`[FileManager] 前端组件数据准备完成，共 ${frontendComponents.length} 个组件`);

            // 不立即发送，等待前端 ready 消息后由 reloadCurrentDocument 发送
            logger.info(`[FileManager] 初始loadHml准备完成，等待前端ready消息`);

            // 更新面板标题
            const fileName = path.basename(document.fileName);
            this._onDidUpdateTitle.fire(`HoneyDesigner: ${fileName}`);
            logger.info(`[FileManager] 文件加载完成并发送到前端: ${fileName}`);

            // 启动 project.json 监听，文件变化时自动推送新配置给前端
            this._setupProjectConfigWatcher(this._filePath!);
            // 启动 i18n/strings.json 监听，文件变化时自动推送新 catalog 给前端
            this._setupI18nCatalogWatcher(this._filePath!);

        } catch (error) {
            logger.error(`从文档加载HML失败: ${error}`);
            vscode.window.showErrorMessage(vscode.l10n.t('Failed to load HML file: {0}', error instanceof Error ? error.message : vscode.l10n.t('Unknown error')));
            this.createNewDocument();
        }
    }

    /**
     * 外部改动与未保存改动冲突时询问用户是否重载。
     * 保存、文档变化、磁盘变化三路监听会接连触发，提示期间到达的后续变化共用同一次询问；
     * 用户确认后读取的是磁盘最新内容。
     * @returns true 表示继续重载
     */
    private _confirmReloadOverUnsavedChanges(): Promise<boolean> {
        if (!this._pendingReloadConfirm) {
            const reload = vscode.l10n.t('Reload');
            const keep = vscode.l10n.t('Keep My Changes');
            const fileName = this._filePath ? path.basename(this._filePath) : '';
            this._pendingReloadConfirm = Promise.resolve(vscode.window.showWarningMessage(
                vscode.l10n.t('{0} was changed outside the designer. Reloading will discard your unsaved design changes.', fileName),
                reload,
                keep
            )).then(choice => {
                if (choice !== reload) {
                    logger.info('[FileManager] 用户保留未保存改动，跳过外部变更重载');
                }
                return choice === reload;
            }).finally(() => {
                this._pendingReloadConfirm = undefined;
            });
        }
        return this._pendingReloadConfirm;
    }

    /**
     * 从文档更新内容（当文档在外部被修改时）
     */
    public async updateFromDocument(): Promise<void> {
        // 如果正在保存事务中，不执行更新（避免我们自己的保存操作触发重新加载）
        if (this._saveManager.getCurrentTransactionId() > 0) {
            logger.debug('[FileManager] 正在保存事务中，跳过updateFromDocument');
            return;
        }

        if (this._filePath) {
            // 命中跨面板「预期写入登记表」：本次磁盘变化是宿主写事务（如导航图
            // 边编辑）自己写入的，跳过重载回灌并消费该登记（时间窗/宽限期语义
            // 见 PendingWriteRegistry；带内容 hash 的登记会读磁盘现值比对，磁盘
            // 已被外部方再次改写时不吞、正常放行重载）。写事务完成后由其回执
            // 负责刷新各面板。
            if (PendingWriteRegistry.getInstance().consumeIfPending(this._filePath)) {
                logger.info(`[FileManager] updateFromDocument: 命中预期写入登记，跳过本次重载: ${this._filePath}`);
                return;
            }
            try {
                logger.debug(`[FileManager] updateFromDocument: 重新加载文件 ${this._filePath}`);
                const document = await vscode.workspace.openTextDocument(this._filePath);
                const diskContent = document.getText();

                // 防御性检查：如果内容为空或无效，跳过更新
                if (!diskContent || !diskContent.includes('<hml')) {
                    logger.warn(`[FileManager] updateFromDocument: 内容异常（长度=${diskContent?.length || 0}），跳过更新`);
                    return;
                }
                
                // 磁盘内容与面板上次写入 / 加载的一致（同一写操作的多路 watcher 回调、
                // 其他面板改了与本文件无关的内容）：重载只会把同样的内容再解析一遍
                if (this._ownContentHash && PendingWriteRegistry.hashContent(diskContent) === this._ownContentHash) {
                    logger.debug('[FileManager] 磁盘内容与面板已知内容一致，跳过重载');
                    return;
                }

                // 设计器有未保存改动时，重载会把它们静默丢掉（Git 切分支、AI 改文件、
                // 其他面板同步视图尺寸都会触发），先询问用户
                if (this._webviewDirty && !(await this._confirmReloadOverUnsavedChanges())) {
                    return;
                }

                logger.debug('[FileManager] 重新加载到设计器');
                await this.loadFromDocument(document);
                // loadFromDocument 只解析数据但不发送到前端（设计为等待 ready 消息）
                // 此时前端已经 ready，需要主动调用 reloadCurrentDocument 推送数据
                await this.reloadCurrentDocument();
            } catch (error) {
                logger.error(`更新文档失败: ${error}`);
            }
        }
    }

    /**
     * 保存HML内容
     *
     * @returns 内容已在磁盘上（写入成功，或磁盘本来就是这份内容）时为 true
     */
    public async saveHml(content: string): Promise<boolean> {
        const result = await this._saveHmlDetailed(content);
        return result === 'saved' || result === 'unchanged';
    }

    /**
     * 保存 HML，返回细分结果。调用方据此决定回执：
     * - saved / unchanged → 磁盘已是设计器内容
     * - reloaded → 用户在写盘冲突里选择加载外部版本，面板已被磁盘内容覆盖
     * - failed → 没写成（含冲突里选择稍后处理）
     */
    private async _saveHmlDetailed(content: string): Promise<'saved' | 'unchanged' | 'reloaded' | 'failed'> {
        try {
            logger.info('[FileManager] 开始保存HML文件');

            if (!this._filePath) {
                logger.info('[FileManager] 没有文件路径，提示用户选择保存位置');

                // 提示用户选择保存位置
                const selectedPath = await this._saveManager.promptSaveLocation(content);
                if (selectedPath) {
                    this._setFilePath(selectedPath);

                    // 更新面板标题
                    const fileName = path.basename(selectedPath);
                    this._onDidUpdateTitle.fire(`HoneyDesigner - ${fileName}`);
                } else {
                    logger.info('[FileManager] 用户取消保存');
                    return 'failed';
                }
            }

            // 执行保存
            const filePath = this._filePath;
            if (!filePath) {
                throw new Error('文件路径无效');
            }

            // 写盘冲突闸：磁盘内容已不是本面板上次读写的那一份，说明外部（AI、git、
            // 另一个面板）改过同一文件。直接覆盖会静默抹掉对方的改动，所以停下来问用户。
            const decision = this._decideWrite(filePath, content);
            if (decision === 'unchanged') {
                logger.info('[FileManager] 磁盘已是本次要保存的内容，跳过写盘');
                this._ownContentHash = PendingWriteRegistry.hashContent(content);
                return 'unchanged';
            }
            if (decision === 'conflict') {
                const outcome = await this._resolveWriteConflict(content);
                if (outcome === 'reloaded') {
                    return 'reloaded';
                }
                if (outcome === 'kept') {
                    logger.info('[FileManager] 写盘冲突：用户选择稍后处理，未覆盖磁盘');
                    return 'failed';
                }
                // overwritten：用户明确要求以自己的版本覆盖，继续往下写
            }

            const transactionId = this._saveManager.beginTransaction(filePath, content);
            logger.debug(`[FileManager] 保存事务ID: ${transactionId}`);

            // 所有 HML 写盘都要登记：各面板 watcher 据此认出「这是自己人写的」，
            // 读取磁盘现值比对 hash 后再决定是否跳过回灌（外部改写不会被吞）
            PendingWriteRegistry.getInstance().register(filePath, PendingWriteRegistry.hashContent(content));
            try {
                await this._saveManager.executeSave(filePath, content, transactionId);
            } catch (error) {
                PendingWriteRegistry.getInstance().unregister(filePath);
                throw error;
            }
            // 写盘成功才记下内容：写盘触发的 watcher 回调据此跳过重载，
            // 也是下一次写盘冲突判定的 baseline
            this._ownContentHash = PendingWriteRegistry.hashContent(content);

            logger.info(`[FileManager] 保存成功: ${path.basename(filePath)}`);
            return 'saved';

        } catch (error) {
            logger.error(`[FileManager] 保存失败: ${error}`);
            vscode.window.showErrorMessage(vscode.l10n.t('Failed to save file: {0}', error instanceof Error ? error.message : vscode.l10n.t('Unknown error')));
            return 'failed';
        }
    }

    /** 读磁盘现值，判断这次保存是否会和外部改动打架 */
    private _decideWrite(filePath: string, content: string): WriteDecision['kind'] {
        let diskContent: string | undefined;
        try {
            diskContent = fs.readFileSync(filePath, 'utf-8');
        } catch {
            diskContent = undefined; // 文件还不存在：没有可冲突的对象
        }
        return decideWrite({
            diskContent,
            baselineHash: this._ownContentHash,
            contentHash: PendingWriteRegistry.hashContent(content),
            hash: PendingWriteRegistry.hashContent,
        }).kind;
    }

    /**
     * 写盘冲突：先把自己的版本落成冲突副本（两边都不丢），再让用户决定保留哪一边。
     * 与 `_confirmReloadOverUnsavedChanges` 一样，并发的多路保存共用同一次询问。
     */
    private _resolveWriteConflict(content: string): Promise<'overwritten' | 'reloaded' | 'kept'> {
        if (!this._pendingWriteConflict) {
            this._pendingWriteConflict = this._askWriteConflict(content)
                .finally(() => { this._pendingWriteConflict = undefined; });
        }
        return this._pendingWriteConflict;
    }

    private async _askWriteConflict(content: string): Promise<'overwritten' | 'reloaded' | 'kept'> {
        const filePath = this._filePath!;
        const fileName = path.basename(filePath);

        // 1. 先把设计器版本写到磁盘上的独立文件：用户接下来无论选哪边，都不会丢改动
        let copyNote = '';
        try {
            const projectRoot = ProjectUtils.findProjectRoot(filePath) || undefined;
            const copyPath = buildConflictCopyPath(filePath, projectRoot, new Date(), p => fs.existsSync(p));
            fs.mkdirSync(path.dirname(copyPath), { recursive: true });
            fs.writeFileSync(copyPath, content, 'utf-8');
            copyNote = vscode.l10n.t('Your version is saved as {0}.', path.relative(projectRoot || path.dirname(filePath), copyPath));
            logger.info(`[FileManager] 写盘冲突：设计器版本已另存 ${copyPath}`);
        } catch (error) {
            logger.warn(`[FileManager] 写盘冲突：另存设计器版本失败 ${error}`);
            copyNote = vscode.l10n.t('Your version could not be copied aside; it is only kept in the designer.');
        }

        // 2. 让用户选
        const overwrite = vscode.l10n.t('Overwrite With Mine');
        const useDisk = vscode.l10n.t('Load External Version');
        // 不再自己加「稍后处理」：modal 提示会自动补一个 Cancel（返回 undefined），
        // 两个按钮行为一样，多一个只会让人犹豫
        const choice = await vscode.window.showWarningMessage(
            vscode.l10n.t('{0} was changed outside the designer while you had unsaved changes.', fileName),
            { modal: true, detail: copyNote },
            overwrite, useDisk,
        );

        if (choice === overwrite) {
            logger.info('[FileManager] 写盘冲突：用户选择以设计器版本覆盖');
            return 'overwritten';
        }
        if (choice === useDisk) {
            logger.info('[FileManager] 写盘冲突：用户选择加载外部版本');
            await this._loadExternalVersion(filePath);
            return 'reloaded';
        }
        // Cancel / 关掉弹框：两边都不动，下次保存再问
        logger.info('[FileManager] 写盘冲突：用户稍后处理');
        return 'kept';
    }

    /** 冲突处理里「加载外部版本」：丢掉设计器内存态，按磁盘内容重画 */
    private async _loadExternalVersion(filePath: string): Promise<void> {
        this.discardPendingSave();
        let diskContent: string;
        try {
            diskContent = fs.readFileSync(filePath, 'utf-8');
        } catch (error) {
            logger.error(`[FileManager] 读取外部版本失败 ${filePath}: ${error}`);
            return;
        }
        if (!diskContent || !diskContent.includes('<hml')) {
            logger.warn('[FileManager] 外部版本内容异常，放弃加载');
            return;
        }
        this.setWebviewDirty(false);
        await this.reloadFromContent(diskContent);
    }

    /**
     * 重新加载当前文档
     */
    /**
     * 重新解析当前 HML 并下发。
     *
     * 共享样式写盘后调用：组件的 style / data 是解析时展开的结果，只改 styles.json
     * 不会让内存里的组件对象更新。样式文件与 HML 是两份文件，走不了 HML 的 watcher。
     */
    /** 当前文件所在工程的共享样式；找不到工程时为空 */
    private loadStyleLibrary() {
        const projectRoot = this._filePath ? ProjectUtils.findProjectRoot(this._filePath) : null;
        return loadSharedStyleLibrary(projectRoot ?? undefined).library;
    }

    public async reparseAndReload(): Promise<void> {
        if (!this._filePath) {
            return;
        }
        try {
            await this._hmlController.loadFile(this._filePath);
            await this.reloadCurrentDocument();
        } catch (error) {
            logger.error(`[FileManager] 共享样式更新后重新解析失败: ${error}`);
        }
    }

    public async reloadCurrentDocument(projectConfig?: ProjectConfig | null): Promise<void> {
        try {
            if (!this._filePath) {
                logger.warn('[FileManager] reloadCurrentDocument: 没有文件路径');
                return;
            }
            
            const hmlDocument = this._hmlController.currentDocument;
            if (!hmlDocument) {
                logger.warn('[FileManager] reloadCurrentDocument: 没有当前文档');
                return;
            }
            
            const hmlContent = this._hmlController.serializeDocument();
            // loadHml 会带上完整视图列表，以此为基准判断后续保存是否需要重扫
            this._lastViewSignature = viewSignature(hmlDocument.view?.components);

            logger.info(`[FileManager] 重新发送loadHml，组件数: ${hmlDocument.view?.components?.length || 0}`);
            
            // 使用统一的发送方法（内部会自动获取 allViews）
            await this.sendLoadHmlMessage(hmlDocument, hmlContent, projectConfig);
        } catch (error) {
            logger.error(`[FileManager] reloadCurrentDocument失败: ${error}`);
        }
    }

    /**
     * 统一的发送 loadHml 消息方法
     * 负责发送组件数据和项目配置到前端
     * 自动扫描并包含所有 view 列表和所有 HML 文件列表
     */
    private async sendLoadHmlMessage(
        hmlDocument: any,
        hmlContent: string,
        providedProjectConfig?: ProjectConfig | null
    ): Promise<void> {
        const loadPrepareStartedAt = performance.now();
        const frontendComponents = this._prepareFrontendComponents(hmlDocument);

        let projectConfig = providedProjectConfig;
        if (projectConfig === undefined) {
            const projectConfigResult = measurePerformance(() =>
                ProjectConfigLoader.loadConfig(this._filePath!)
            );
            projectConfig = projectConfigResult.value;
            if (this._performanceContext) {
                this._performanceContext.metrics.projectConfigMs =
                    (this._performanceContext.metrics.projectConfigMs || 0) + projectConfigResult.durationMs;
            }
        }
        const designerConfig = ProjectConfigLoader.getDesignerConfig(projectConfig);

        // 加载时统一将所有 hg_view 尺寸对齐到当前项目分辨率。
        // 这是唯一可靠的自愈点：无论首次打开、切换 tab 重载还是 undo/redo，
        // 前端拿到的 hg_view 尺寸始终与 project.json 分辨率一致，且不依赖 webview 是否存活。
        // hg_view 尺寸不参与 C 代码生成（GUI_VIEW_INSTANCE 不吃宽高），此处仅保证画布显示正确。
        if (projectConfig?.resolution) {
            const { width, height } = ProjectUtils.parseResolution(projectConfig.resolution);
            if (width > 0 && height > 0) {
                for (const comp of frontendComponents) {
                    if (comp.type === 'hg_view' && comp.position &&
                        (comp.position.width !== width || comp.position.height !== height)) {
                        comp.position = { ...comp.position, width, height };
                    }
                }
            }
        }

        // 获取项目根目录
        const projectRoot = ProjectUtils.findProjectRoot(this._filePath!);
        const projectI18nCatalog = projectRoot
            ? loadProjectI18nCatalog(projectRoot)
            : createEmptyCatalog('en-US');
        // 记入同步缓存：后续外部改动以它为基准做 diff，页面保存时以它做三方合并的 base
        const projectI18nCatalogRevision = projectRoot
            ? ProjectI18nSyncService.rememberCatalog(projectRoot, projectI18nCatalog)
            : undefined;
        // 共享样式随工程文件下发；组件属性已在解析时合并过样式，这里只给面板用
        const sharedStylesInfo = loadSharedStyleLibrary(projectRoot ?? undefined);
        
        const projectScanStartedAt = performance.now();
        const scanMetrics = this._performanceContext?.metrics;
        const scanResult = await scanProjectHml(this._filePath!, scanMetrics);
        const allViews = scanResult.views;
        const allHmlFiles = scanResult.hmlFiles;
        const currentNorm = normalizeHmlFilePath(this._filePath!);
        const otherFileComponentIds = [...scanResult.componentIdsByFile.entries()]
            .filter(([filePath]) => filePath !== currentNorm)
            .flatMap(([, componentIds]) => componentIds);
        if (this._performanceContext) {
            this._performanceContext.metrics.projectScanMs = performance.now() - projectScanStartedAt;
        }
        logger.info(`[FileManager] 跨文件组件 ID 数量: ${otherFileComponentIds.length}, IDs: ${otherFileComponentIds.join(', ')}`);
        
        // 获取当前 VSCode 语言设置
        const locale = vscode.env.language;
        
        // 获取仿真运行状态
        const SimulationService = require('../simulation/SimulationService').SimulationService;
        const isSimulationRunning = SimulationService.isSimulationRunning();
        
        // 获取 GUI 库版本信息
        const targetEngine = projectConfig?.targetEngine || 'honeygui';
        const guiVersion = GuiVersionReader.getVersion(targetEngine);
        
        if (this._performanceContext) {
            this._performanceContext.metrics.loadPrepareMs = performance.now() - loadPrepareStartedAt;
        }

        this._panel.webview.postMessage({
            command: 'loadHml',
            loadId: this._performanceContext?.loadId,
            hostStartedAt: this._performanceContext?.startedAt,
            hostMetrics: this._performanceContext?.metrics,
            content: hmlContent,
            document: {
                ...hmlDocument,
                view: {
                    ...hmlDocument.view,
                    components: frontendComponents
                }
            },
            components: frontendComponents,
            projectConfig: projectConfig,
            projectI18nCatalog: projectI18nCatalog,
            projectI18nCatalogRevision,
            previewLocale: projectI18nCatalog.activeLocale || projectI18nCatalog.defaultLocale,
            sharedStyles: sharedStylesInfo.library,
            sharedStylesFileExists: sharedStylesInfo.exists,
            sharedStylesErrors: sharedStylesInfo.errors,
            designerConfig: designerConfig || { canvasBackgroundColor: '#3c3c3c' },
            projectRoot: projectRoot,
            allViews: allViews,
            allHmlFiles: allHmlFiles,
            otherFileComponentIds: otherFileComponentIds,
            currentFilePath: this._filePath,
            locale: locale,
            isSimulationRunning: isSimulationRunning,
            guiVersion: guiVersion
        });
    }


}
