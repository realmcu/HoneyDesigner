/**
 * 浏览器版工作台：顶部工程栏 + 复用的 React 设计器
 */
import React, { useEffect, useRef, useState } from 'react';
import * as path from 'path';
import App from '../../webview/App';
import { useDesignerStore } from '../../webview/store';
import { clearUriCache } from '../../webview/hooks/useWebviewUri';
import { clearFontCache } from '../../webview/hooks/useFontLoader';
import { t } from '../../webview/i18n';
import { HmlTemplateManager } from '../../hml/HmlTemplateManager';
import {
    StoredProject,
    ProjectSync,
    DirectoryWatcher,
    SyncState,
    loadProjectIntoVfs,
    hasDirectoryPermission,
    requestDirectoryPermission,
    applyExternalChange,
} from '../host/projectStore';
import { RemoteWatcher } from '../host/remoteProject';
import { postToEmbedder } from '../host/embedBridge';
import { registerHostNavigation } from '../../webview/utils/hostNavigation';
import { SelectionReporter } from '../host/selectionPush';
import { openDesigner, findMainHml, OpenedDesigner } from '../host/browserHost';
import { isExampleProject } from '../host/exampleProjects';
import { entryViewDrawnByCode } from '../../simulation/HmlPreviewPrep';
import { exportProjectZip, downloadBlob } from '../host/projectZip';
import { hostUi } from '../host/hostUi';
import * as fs from '../shims/fs';
import { Sparkles } from 'lucide-react';
import { makeViewKey, type ViewKey } from '../../shared/navContract';
import type { ViewInfo } from '../../webview/types';
import { AiPanel } from '../ai/AiPanel';
import { externalBridge, DEFAULT_BRIDGE_PORT, type BridgeState } from '../ai/externalBridge';

/** AI 面板开关记在浏览器里，下次打开工程沿用 */
const AI_PANEL_STORAGE_KEY = 'honeygui.web.ai.panelOpen';

/** AI 助手暂时下线：当前功能还太局限，先不放入口；改回 true 即恢复 */
const AI_PANEL_ENABLED = false;

interface WorkbenchProps {
    project: StoredProject;
    onClose(): void;
    /** DSH 侧栏面板模式：不显示顶部工程栏，只留画布（预览优先） */
    embed?: boolean;
}

type Phase =
    | { kind: 'permission' }
    | { kind: 'loading' }
    | { kind: 'ready'; opened: OpenedDesigner; sync: ProjectSync }
    | { kind: 'error'; message: string };

/** 新建 HML 文件的文件名规则：与组件 id 命名一致，避免生成非法控件名 */
const HML_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

function entryDrawnByCode(root: string): boolean {
    const uiDir = path.posix.join(root, 'ui');
    if (!fs.existsSync(uiDir)) {
        return false;
    }
    const files = (fs.readdirSync(uiDir, { recursive: true }) as string[]).filter(name => name.endsWith('.hml'));
    return entryViewDrawnByCode(files.map(name => fs.readFileSync(path.posix.join(uiDir, name), 'utf8') as string));
}

/** 关闭或切换工程前清空内存文件系统中的工程目录，避免多个工程的文件残留 */
function unloadProjectFiles(root: string): void {
    fs.rmSync(root, { recursive: true, force: true });
}

/**
 * 指定的入口 HML（DSH 面板回到上次打开的文件用）：必须是工程 ui/ 下存在的 .hml，
 * 否则返回 undefined，由调用方退回 project.json 的入口。
 */
function initialHmlOf(root: string, relative: string | undefined): string | undefined {
    if (!relative) {
        return undefined;
    }
    const normalized = relative.replace(/\\/g, '/').replace(/^\/+/, '');
    if (!normalized.startsWith('ui/') || !normalized.endsWith('.hml') || normalized.split('/').includes('..')) {
        return undefined;
    }
    const candidate = path.posix.join(root, normalized);
    return fs.existsSync(candidate) ? candidate : undefined;
}

export function Workbench({ project, onClose, embed = false }: WorkbenchProps) {
    const [phase, setPhase] = useState<Phase>({ kind: 'loading' });
    const [syncState, setSyncState] = useState<SyncState>('idle');
    const [attempt, setAttempt] = useState(0);
    const [aiOpen, setAiOpen] = useState(() => AI_PANEL_ENABLED && globalThis.localStorage?.getItem(AI_PANEL_STORAGE_KEY) === '1');
    const currentFilePath = useDesignerStore(state => state.currentFilePath);
    const openedRef = useRef<{ opened?: OpenedDesigner; sync?: ProjectSync; watcher?: DirectoryWatcher; remote?: RemoteWatcher; selection?: SelectionReporter; root?: string }>({});
    const hostRef = useRef<HTMLDivElement>(null);
    const [bridgeState, setBridgeState] = useState<BridgeState>(externalBridge.getState());

    useEffect(() => {
        let cancelled = false;

        const start = async () => {
            if (project.mode === 'directory' && project.handle && !(await hasDirectoryPermission(project.handle))) {
                setPhase({ kind: 'permission' });
                return;
            }
            setPhase({ kind: 'loading' });
            try {
                const root = await loadProjectIntoVfs(project);
                openedRef.current.root = root;
                const hmlPath = initialHmlOf(root, project.initialFile) ?? findMainHml(root);
                if (!hmlPath) {
                    throw new Error(t('No HML file found in the ui/ folder'));
                }
                const sync = new ProjectSync(project, root);
                sync.onStateChange(state => setSyncState(state));
                // 示例工程，以及入口视图靠 C 代码绘制（快速预览是空白画面）的工程默认完整仿真
                const defaultMode = isExampleProject(project) || entryDrawnByCode(root) ? 'full' : 'preview';
                // DSH 面板：宿主认真实目录；宿主转换资源 / 编译前先把待写回的改动推到磁盘
                const hosted = project.mode === 'remote' && project.ws
                    ? { ws: project.ws, flush: () => sync.flush() }
                    : undefined;
                const opened = await openDesigner(root, hmlPath, project.id, defaultMode, hosted);
                if (cancelled) {
                    opened.dispose();
                    sync.dispose();
                    return;
                }
                // 本地目录工程：轮询磁盘，AI 工具等外部程序改了文件后画布跟着刷新。
                // project.json / 资源 / i18n 由宿主自己的文件监听处理，这里只需重载当前 HML
                // （有未保存改动时 updateFromDocument 会先询问用户）
                let watcher: DirectoryWatcher | undefined;
                if (project.mode === 'directory' && project.handle) {
                    watcher = new DirectoryWatcher(project.handle, root, sync, changed => {
                        const current = opened.designer.currentFilePath;
                        if (current && changed.includes(fs.vfs.normalize(current))) {
                            void opened.designer.updateFromDocument();
                        }
                    });
                    void watcher.start();
                }
                // DSH 面板：工程目录由本机宿主服务托管，变更经 SSE 推过来
                let remote: RemoteWatcher | undefined;
                if (project.mode === 'remote' && project.ws) {
                    remote = new RemoteWatcher(project.ws, root, {
                        applyExternal: applyExternalChange,
                        onExternalChange: changed => {
                            const current = opened.designer.currentFilePath;
                            if (current && changed.includes(fs.vfs.normalize(current))) {
                                void opened.designer.updateFromDocument();
                            }
                        },
                    });
                    remote.start();
                }
                // DSH 面板：把实时选区推给宿主服务，agent 的 honeygui_selection 工具读它
                let selection: SelectionReporter | undefined;
                if (project.mode === 'remote' && project.ws) {
                    selection = new SelectionReporter(project.ws, { root, name: project.name });
                    selection.start();
                }
                // App 在挂载时读取 window.vscodeAPI 并发送 ready
                window.vscodeAPI = opened.panel.createDesignerApi();
                openedRef.current = { opened, sync, watcher, remote, selection, root };
                setPhase({ kind: 'ready', opened, sync });
            } catch (error) {
                if (!cancelled) {
                    setPhase({ kind: 'error', message: error instanceof Error ? error.message : String(error) });
                }
            }
        };
        void start();

        return () => {
            cancelled = true;
            const { opened, sync, watcher, remote, selection, root } = openedRef.current;
            watcher?.dispose();
            remote?.dispose();
            selection?.dispose();
            opened?.dispose();
            // dispose 会写出设计器排队的最后一次保存，写完再回写存储
            if (sync) {
                const finalSave = opened?.designer.finalSave ?? Promise.resolve();
                void finalSave.then(() => sync.flush()).finally(() => {
                    sync.dispose();
                    if (root) {
                        unloadProjectFiles(root);
                    }
                });
            } else if (root) {
                unloadProjectFiles(root);
            }
            openedRef.current = {};
            window.vscodeAPI = undefined;
            // 资源 URI 缓存以工程内相对路径为键，切换工程后必须失效
            clearUriCache();
            clearFontCache();
            // 重置设计器内存状态，下次打开工程时从空白开始
            useDesignerStore.setState(useDesignerStore.getInitialState(), true);
        };
    }, [project, attempt]);

    // 连接外部 AI：离开工程 / 关页面时断开，避免会话悬着
    useEffect(() => externalBridge.onStateChange(setBridgeState), []);

    // DSH 面板：切换 HML 后告诉外层插件，插件按会话记住，切会话、重启后回到这个文件
    useEffect(() => {
        if (project.mode !== 'remote' || !project.ws || phase.kind !== 'ready' || !currentFilePath) {
            return;
        }
        const relative = path.posix.relative(phase.opened.projectRoot, currentFilePath);
        if (relative && !relative.startsWith('..')) {
            postToEmbedder({ type: 'honeygui:file', ws: project.ws, file: relative });
        }
    }, [project, phase, currentFilePath]);

    // 标签页/窗口标题带上工程名：侧栏面板的标签、浏览器历史都读它
    useEffect(() => {
        const doc = globalThis.document;
        if (!doc) {
            return;
        }
        const previous = doc.title;
        doc.title = `${project.name} — HoneyGUI`;
        return () => {
            doc.title = previous;
        };
    }, [project]);

    // 面板模式预览优先：画布自动适配面板宽度，面板被拖宽/全屏后继续跟随
    useEffect(() => {
        if (!embed || phase.kind !== 'ready') {
            return;
        }
        let timer: ReturnType<typeof setTimeout> | undefined;
        const fit = () => {
            if (timer) {
                clearTimeout(timer);
            }
            timer = setTimeout(() => useDesignerStore.getState().fitContentToView(), 90);
        };
        // loadHml 是异步送达的：组件还没进 store 时 fit 会直接返回，等第一份内容到达再适配
        let fitted = false;
        const unsubscribe = useDesignerStore.subscribe(state => {
            if (!fitted && state.components.length > 0) {
                fitted = true;
                fit();
            }
        });
        if (useDesignerStore.getState().components.length > 0) {
            fitted = true;
            fit();
        }
        const element = hostRef.current;
        const observer = element && typeof ResizeObserver !== 'undefined' ? new ResizeObserver(fit) : undefined;
        observer?.observe(element!);
        return () => {
            if (timer) {
                clearTimeout(timer);
            }
            unsubscribe();
            observer?.disconnect();
        };
    }, [embed, phase]);

    useEffect(() => {
        const onUnload = () => externalBridge.disconnectOnUnload();
        globalThis.addEventListener('beforeunload', onUnload);
        return () => {
            globalThis.removeEventListener('beforeunload', onUnload);
            void externalBridge.disconnect();
        };
    }, []);

    const grantPermission = async () => {
        if (project.handle && await requestDirectoryPermission(project.handle)) {
            setAttempt(n => n + 1);
        }
    };

    const exportZip = async () => {
        if (phase.kind !== 'ready') {
            return;
        }
        await phase.opened.designer.flushPendingSave();
        await phase.sync.flush();
        const zip = exportProjectZip(phase.opened.projectRoot, project.name);
        downloadBlob(zip, `${project.name}.zip`);
    };

    const showCode = () => {
        if (phase.kind === 'ready') {
            void hostUi.showCode('');
        }
    };

    /** 在 ui/ 下新建 HML 文件并切换过去（工程文件树的替代入口） */
    const createHmlFile = async () => {
        if (phase.kind !== 'ready') {
            return;
        }
        const root = phase.opened.projectRoot;
        const uiDir = path.posix.join(root, 'ui');
        const existing = new Set(fs.vfs.listFiles(uiDir)
            .map(file => path.posix.basename(file).toLowerCase()));

        const name = await hostUi.showInput({
            prompt: t('New HML File'),
            placeHolder: t('HML file name'),
            validateInput: value => {
                const base = value.trim().replace(/\.hml$/i, '');
                // 尚未输入时不报错，交由确认按钮的空值检查拦截
                if (!base) {
                    return undefined;
                }
                if (!HML_NAME_PATTERN.test(base)) {
                    return t('Use letters, numbers and underscores; start with a letter or underscore.');
                }
                return existing.has(`${base.toLowerCase()}.hml`) ? t('An HML file with this name already exists in ui/.') : undefined;
            },
        });
        const fileName = name?.trim().replace(/\.hml$/i, '');
        if (!fileName) {
            return;
        }
        if (useDesignerStore.getState().isDirty
            && !globalThis.confirm(t('The design has unsaved changes. Switch files and discard them?'))) {
            return;
        }

        const target = path.posix.join(uiDir, `${fileName}.hml`);
        try {
            const config = useDesignerStore.getState().projectConfig;
            fs.mkdirSync(uiDir, { recursive: true });
            fs.writeFileSync(target, HmlTemplateManager.generateMainHml(
                fileName,
                config?.resolution || '480X272',
                config?.appId,
                config?.minSdk,
                config?.pixelMode,
                false
            ), 'utf8');
        } catch (cause) {
            void hostUi.showMessage('error', t('Failed to create HML file: {0}', cause instanceof Error ? cause.message : String(cause)), [], false);
            return;
        }

        useDesignerStore.getState().clearSelection();
        useDesignerStore.getState().setSelectedAsset(null);
        window.vscodeAPI?.postMessage({ command: 'switchFile', filePath: target });
    };

    /**
     * 删除当前打开的 HML 文件。
     *
     * 拦截三种情况，避免删出「工程打不开」或「跳转全断」：
     * ① project.json 指定的 mainHmlFile —— 删掉它等于毁了工程入口；
     * ② ui/ 下最后一个 HML —— 设计器没有可打开的文件；
     * ③ 被其它 HML 的 switchView 引用的 view —— 删除后跳转变成断链。
     * 前两条直接拒绝；第三条列出被谁引用，用户确认后才删。
     */
    const confirmDeleteHml = (target: string): boolean => {
        const sel = useDesignerStore.getState();
        const root = phase.kind === 'ready' ? phase.opened.projectRoot : '';
        const rel = path.posix.relative(root, target);

        // mainHmlFile 不在 ProjectConfig 接口里（各工程自行扩展），直接读 project.json
        let mainHml: unknown;
        try {
            const raw = fs.readFileSync(path.posix.join(root, 'project.json'), 'utf8') as string;
            mainHml = (JSON.parse(raw) as { mainHmlFile?: unknown }).mainHmlFile;
        } catch {
            // 读不到就当没有主文件声明，继续走后面的检查
        }
        if (typeof mainHml === 'string' && path.posix.normalize(mainHml) === path.posix.normalize(rel)) {
            void hostUi.showMessage('warning', t('Cannot delete the main HML file declared in project.json. Set another mainHmlFile first.'), [], true);
            return false;
        }
        if ((sel.allHmlFiles || []).filter(f => f.path !== target).length === 0) {
            void hostUi.showMessage('warning', t('This is the only HML file in the project. Create another one before deleting it.'), [], true);
            return false;
        }

        // 被引用：其它文件里的 switchView 以本文件某个 view 为 target
        const doomed = (sel.allViews || []).filter(v => v.filePath && path.posix.resolve(v.filePath) === path.posix.resolve(target));
        // 一律用复合键空间比较：viewKey 缺失时按同一规则补出，否则与 edge.targetViewKey
        // （始终是复合键）不在同一空间，会把引用判漏
        const viewKeyOf = (v: ViewInfo): ViewKey =>
            v.viewKey ?? makeViewKey(v.fileRelative ?? v.file, v.id);
        const doomedKeys = new Set(doomed.map(viewKeyOf));
        const doomedNames = new Set(doomed.map(v => v.id).concat(doomed.map(v => v.name)));
        const inbound = new Set<string>();
        for (const view of sel.allViews || []) {
            if (doomedKeys.has(viewKeyOf(view))) {
                continue;
            }
            for (const edge of view.edges || []) {
                const hits = edge.targetViewKey
                    ? doomedKeys.has(edge.targetViewKey)
                    : doomedNames.has(edge.target);
                if (hits) {
                    inbound.add(viewKeyOf(view));
                }
            }
        }

        const prompt = inbound.size > 0
            ? t('The following views link to "{0}": {1}. Deleting it will break those jumps. Delete anyway?', rel, [...inbound].join(', '))
            : t('Delete "{0}"? This cannot be undone.', rel);
        return globalThis.confirm(prompt);
    };

    const deleteHmlFile = async () => {
        if (phase.kind !== 'ready' || !currentFilePath) {
            return;
        }
        const target = currentFilePath;
        const sel = useDesignerStore.getState();

        if (sel.isDirty && !globalThis.confirm(t('The design has unsaved changes. Switch files and discard them?'))) {
            return;
        }
        if (!confirmDeleteHml(target)) {
            return;
        }

        try {
            // 先把待同步的改动落盘，避免删除后残留脏队列又把它写回去
            await phase.opened.designer.flushPendingSave();
            await phase.sync.flush();
            fs.rmSync(target);

            const root = phase.opened.projectRoot;
            const fallback = (sel.allHmlFiles || [])
                .map(f => f.path)
                .filter(p => p !== target)
                .sort((a, b) => path.posix.relative(root, a).split('/').length - path.posix.relative(root, b).split('/').length
                    || a.localeCompare(b))[0];
            if (!fallback) {
                // 理论到不了这里（confirmDeleteHml 已拦截），兜底防崩
                return;
            }

            sel.clearSelection();
            sel.setSelectedAsset(null);
            window.vscodeAPI?.postMessage({ command: 'switchFile', filePath: fallback });
            void hostUi.showMessage('info', t('Deleted "{0}".', path.posix.relative(root, target)), [], false);
        } catch (cause) {
            void hostUi.showMessage('error', t('Failed to delete HML file: {0}', cause instanceof Error ? cause.message : String(cause)), [], false);
        }
    };

    const close = async () => {
        if (phase.kind === 'ready') {
            if (useDesignerStore.getState().isDirty && !globalThis.confirm(t('The design has unsaved changes. Close anyway?'))) {
                return;
            }
            await phase.opened.designer.flushPendingSave();
            await phase.sync.flush();
        }
        onClose();
    };

    // 设计器工程菜单里的「返回工程列表」：DSH 面板隐藏了顶部工程栏，这是回到启动页
    // （新建 / 打开别的工程）的唯一入口。close 闭包随 phase 变化，经 ref 取最新的，只注册一次
    const closeRef = useRef(close);
    closeRef.current = close;
    useEffect(() => registerHostNavigation({ backToProjects: () => void closeRef.current() }), []);

    /**
     * 连接到外部 AI（MCP）：只有用户手输配对码才建立会话。
     * 已连接时点同一个按钮就是断开。
     */
    const toggleExternalAi = async () => {
        if (bridgeState === 'connected') {
            await externalBridge.disconnect();
            void hostUi.showMessage('info', t('Disconnected from the external AI.'), [], false);
            return;
        }
        const input = await hostUi.showInput({
            prompt: t('Pairing code'),
            placeHolder: t('Ask your AI tool "what is selected?" and enter the pairing code it gives you (for example 123456, or 123456:38914 for another port).'),
        });
        if (!input) {
            return;
        }
        // 允许「配对码:端口」，桥换端口时页面不用另开设置
        const [code, portText] = input.trim().split(':');
        const port = Number(portText) > 0 ? Number(portText) : DEFAULT_BRIDGE_PORT;
        try {
            await externalBridge.connect(code.trim(), port, project.name);
            void hostUi.showMessage('info', t('Connected. Your AI tool can now read what you select.'), [], false);
        } catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            const message = reason === 'BRIDGE_UNREACHABLE'
                ? t('Cannot reach the AI tool at {0}. Make sure the honeydesigner-mcp server is enabled in your AI tool and the AI session is open, then try again.', `127.0.0.1:${port}`)
                : reason === 'INVALID_CODE'
                    ? t('Wrong pairing code. Ask your AI tool for the current code.')
                    : reason === 'TOO_MANY_ATTEMPTS'
                        ? t('Too many wrong pairing codes. Wait a minute and try again.')
                        : reason;
            void hostUi.showMessage('error', message, [], true);
        }
    };

    const toggleAi = (open: boolean) => {
        setAiOpen(open);
        globalThis.localStorage?.setItem(AI_PANEL_STORAGE_KEY, open ? '1' : '0');
    };

    const syncLabel = syncState === 'saving' ? t('Saving...')
        : syncState === 'error' ? t('Save failed')
        : project.mode === 'browser' ? t('Browser storage') : t('Local folder');

    return (
        <div className={`web-workbench${embed ? ' web-embed' : ''}`}>
            {!embed && <div className="web-topbar">
                <button className="web-button" onClick={close}>← {t('Back to Projects')}</button>
                <span className="web-topbar-title">{project.name}</span>
                {phase.kind === 'ready' && currentFilePath && (
                    <span className="web-topbar-file" title={path.posix.relative(phase.opened.projectRoot, currentFilePath)}>
                        {path.posix.relative(phase.opened.projectRoot, currentFilePath)}
                    </span>
                )}
                <span className={`web-sync web-sync-${syncState}`}>{syncLabel}</span>
                <span className="web-topbar-spacer" />
                <button className="web-button" onClick={() => void createHmlFile()} disabled={phase.kind !== 'ready'}>{t('New HML File')}</button>
                <button
                    className="web-button"
                    onClick={() => void deleteHmlFile()}
                    disabled={phase.kind !== 'ready' || !currentFilePath}
                    title={currentFilePath ? path.posix.relative(phase.kind === 'ready' ? phase.opened.projectRoot : '', currentFilePath) : undefined}
                >
                    {t('Delete HML File')}
                </button>
                <button className="web-button" onClick={showCode} disabled={phase.kind !== 'ready'}>{t('Generated Code')}</button>
                <button
                    className={`web-button${bridgeState === 'connected' ? ' web-button-active' : ''}`}
                    onClick={() => void toggleExternalAi()}
                    disabled={phase.kind !== 'ready' || bridgeState === 'connecting'}
                    title={t('The external AI can read your current selection while connected.')}
                >
                    {bridgeState === 'connected'
                        ? t('Disconnect from External AI')
                        : bridgeState === 'connecting' ? t('Connecting...') : t('Connect to External AI')}
                </button>
                {AI_PANEL_ENABLED && (
                    <button
                        className={`web-button${aiOpen ? ' web-button-active' : ''}`}
                        onClick={() => toggleAi(!aiOpen)}
                        disabled={phase.kind !== 'ready'}
                        aria-pressed={aiOpen}
                    >
                        <Sparkles size={13} /> {t('AI Assistant')}
                    </button>
                )}
                <button className="web-button primary" onClick={exportZip} disabled={phase.kind !== 'ready'}>{t('Export ZIP')}</button>
            </div>}
            <div className="web-designer-host" ref={hostRef}>
                {phase.kind === 'ready' && (
                    <div className="web-workspace">
                        <div className="web-workspace-designer"><App key={project.id} embed={embed} /></div>
                        {AI_PANEL_ENABLED && aiOpen && (
                            <AiPanel
                                key={project.id}
                                designer={phase.opened.designer}
                                projectRoot={phase.opened.projectRoot}
                                onClose={() => toggleAi(false)}
                            />
                        )}
                    </div>
                )}
                {phase.kind === 'loading' && <div className="web-center web-muted">{t('Loading...')}</div>}
                {phase.kind === 'permission' && (
                    <div className="web-center">
                        <p>{t('The browser needs permission to access the local folder "{0}".', project.name)}</p>
                        <button className="web-button primary" onClick={grantPermission}>{t('Grant Access')}</button>
                    </div>
                )}
                {phase.kind === 'error' && (
                    <div className="web-center">
                        <p className="web-field-error">{phase.message}</p>
                        {/* 面板里也要能回启动页：工程目录被删了，重试永远不会成功 */}
                        <div style={{ display: 'flex', gap: 8, justifyContent: 'center' }}>
                            {embed && <button className="web-button" onClick={() => setAttempt(n => n + 1)}>{t('Retry')}</button>}
                            <button className="web-button" onClick={onClose}>{t('Back to Projects')}</button>
                        </div>
                    </div>
                )}
            </div>
        </div>
    );
}
