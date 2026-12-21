/**
 * 浏览器宿主：在页面内创建与 VS Code 扩展相同的 DesignerPanel
 *
 * DesignerPanel / FileManager / MessageHandler / AssetManager 等宿主模块原样复用，
 * 它们依赖的 vscode、fs、child_process 在 webpack.web.config.js 中被替换为 src/web/shims。
 */
import * as path from 'path';
import * as vscode from '../shims/vscode';
import * as fs from '../shims/fs';
import { DesignerPanel } from '../../designer/DesignerPanel';
import { BrowserWebviewPanel } from './browserWebviewPanel';
import { setWorkspaceFolder, setHostedWorkspace, getHostedWorkspace, getWorkspaceFolder } from './webEnvironment';
import { SimulationController, SimulationFlow } from '../sim/simulationController';
import type { SimulationMode } from '../sim/simulationService';

// 选区快照要标明来源（浏览器版 / 扩展版），同一份 DesignerPanel 代码两种环境都用
DesignerPanel.setEnvironment('web');

/** 需要本机工具链（SCons / Python / 串口）的命令，浏览器版给出说明而不是静默失败 */
const DESKTOP_ONLY_COMMANDS = [
    'honeygui.simulation.debug',
    'honeygui.uartDownload',
    'honeygui.uartDownload.quick',
    'honeygui.log.capture',
    'honeygui.log.menu',
    'honeygui.log.parseFile',
];

/**
 * 清理工程生成物（页面的内存文件系统）：与桌面版 SimulationRunner.clean 同一套规则。
 * 普通清理删 build/ 和 src/ui；深度清理再删 src 下生成物，保留 user/、callbacks/ 与入口文件。
 */
function cleanProjectInBrowser(projectRoot: string, deep: boolean): string[] {
    const removed: string[] = [];
    const remove = (target: string, label: string) => {
        if (!fs.existsSync(target)) {
            return;
        }
        fs.rmSync(target, { recursive: true, force: true });
        removed.push(label);
    };
    remove(path.posix.join(projectRoot, 'build'), 'build');
    const srcDir = path.posix.join(projectRoot, 'src');
    if (deep) {
        let entryFile = 'HoneyGUIEntry.c';
        try {
            const config = JSON.parse(fs.readFileSync(path.posix.join(projectRoot, 'project.json'), 'utf8') as string);
            if (typeof config.name === 'string' && config.name) {
                entryFile = `${config.name}Entry.c`;
            }
        } catch {
            // project.json 缺失或损坏时用默认入口文件名
        }
        const preserveDirs = ['user', 'callbacks'];
        if (fs.existsSync(srcDir)) {
            for (const name of fs.readdirSync(srcDir) as string[]) {
                if (preserveDirs.includes(name) || name === entryFile) {
                    continue;
                }
                remove(path.posix.join(srcDir, name), `src/${name}`);
            }
        }
    } else {
        remove(path.posix.join(srcDir, 'ui'), 'src/ui');
    }
    return removed;
}

/** 宿主转换资源的回执（见 dsh-honeygui-designer 的 POST /api/convert） */
interface HostedConvertResult {
    ok?: boolean;
    artifacts?: number;
    durationMs?: number;
    error?: string | { message?: string };
}

/**
 * DSH 面板里的「转换资源」：交给宿主用无头引擎转 assets/、打包 romfs（不需要编译器）。
 * 先把页面里没写回的改动（例如刚导入的图片）推到磁盘，宿主转换的才是最新内容。
 */
async function convertResourcesOnHost(ws: string): Promise<void> {
    await beforeHostedCommand?.();
    const result = await vscode.window.withProgress({ title: vscode.l10n.t('Converting assets...') }, async () => {
        const response = await fetch(`/api/convert?ws=${encodeURIComponent(ws)}`, { method: 'POST' });
        return await response.json().catch(() => ({ ok: false, error: `HTTP ${response.status}` })) as HostedConvertResult;
    });
    if (result?.ok) {
        await vscode.window.showInformationMessage(
            vscode.l10n.t('Resources converted: {0} files in {1} ms.', result.artifacts ?? 0, result.durationMs ?? 0)
        );
        return;
    }
    const reason = typeof result?.error === 'string' ? result.error : result?.error?.message;
    await vscode.window.showErrorMessage(vscode.l10n.t('Resource conversion failed: {0}', reason || 'unknown error'));
}

/** 宿主命令执行前的准备（Workbench 注入：把待写回的改动推到磁盘） */
let beforeHostedCommand: (() => Promise<void>) | undefined;

/**
 * 仿真由页面级控制器驱动（构建 Worker + 引擎 + 浮动窗口），在 src/web/index.tsx 创建后注入。
 * 命令只在这里注册一次，当前活动面板用来回发工具栏状态。
 */
let simulation: SimulationController | undefined;
/** 工具栏最近一次勾选的仿真阶段；在仿真窗口切换方式时沿用 */
let lastFlow: SimulationFlow = { convert: true, codegen: true, simulate: true };

/** 仿真方式（快速预览 / 完整仿真）按工程记在浏览器里，下次打开沿用 */
const SIMULATION_MODE_STORAGE_KEY = 'honeygui.web.simulationMode';
let simulationModeKey = SIMULATION_MODE_STORAGE_KEY;

function savedSimulationMode(fallback: SimulationMode): SimulationMode {
    const saved = globalThis.localStorage?.getItem(simulationModeKey);
    return saved === 'full' || saved === 'preview' ? saved : fallback;
}

export function setSimulationController(controller: SimulationController): void {
    simulation = controller;
    controller.setMode('preview');
}

/** 仿真窗口切换仿真方式：记住选择，并按新方式重新开始仿真 */
export function restartSimulation(mode: SimulationMode): void {
    globalThis.localStorage?.setItem(simulationModeKey, mode);
    simulation?.setMode(mode);
    void vscode.commands.executeCommand('honeygui.simulation', { flow: lastFlow });
}

/** 仿真窗口的关闭按钮：与工具栏「停止」走同一条命令，工具栏才会复位 */
export function stopSimulation(): void {
    void vscode.commands.executeCommand('honeygui.simulation.stop');
}

let commandsRegistered = false;
/** 当前打开的面板；桌面专属命令结束后需向它回发 operationComplete 以复位工具栏忙碌态 */
let activePanel: BrowserWebviewPanel | undefined;

function registerBrowserCommands(): void {
    if (commandsRegistered) {
        return;
    }
    commandsRegistered = true;
    for (const id of DESKTOP_ONLY_COMMANDS) {
        vscode.commands.registerCommand(id, async () => {
            try {
                await vscode.window.showInformationMessage(
                    vscode.l10n.t('This feature requires the local toolchain. Export the project as ZIP and open it in VS Code with the HoneyGUI extension.'),
                    { modal: true }
                );
            } finally {
                // VS Code 中由 SimulationService 回发；浏览器版没有它，这里代为复位
                void activePanel?.webview.postMessage({ command: 'operationComplete', operation: id });
            }
        });
    }
    // 转换资源：DSH 面板交给宿主；纯静态托管没有宿主，仍提示到 VS Code 里做
    vscode.commands.registerCommand('honeygui.convertResource', async () => {
        try {
            const ws = getHostedWorkspace();
            if (ws) {
                await convertResourcesOnHost(ws);
            } else {
                await vscode.window.showInformationMessage(
                    vscode.l10n.t('This feature requires the local toolchain. Export the project as ZIP and open it in VS Code with the HoneyGUI extension.'),
                    { modal: true }
                );
            }
        } catch (error) {
            await vscode.window.showErrorMessage(
                vscode.l10n.t('Resource conversion failed: {0}', error instanceof Error ? error.message : String(error))
            );
        } finally {
            void activePanel?.webview.postMessage({ command: 'operationComplete', operation: 'honeygui.convertResource' });
        }
    });
    // 清理生成物：普通清理 / 深度清理。DSH 面板里由宿主删磁盘上的 build/ 与生成物，
    // 页面内存文件系统同步删一份；纯浏览器工程只删内存文件系统（ProjectSync 会写回持久层）。
    vscode.commands.registerCommand('honeygui.simulation.clean', async () => {
        let cleaned = false;
        try {
            const choice = await vscode.window.showInformationMessage(
                vscode.l10n.t('Select cleanup method'),
                { modal: true },
                vscode.l10n.t('Normal Clean'),
                vscode.l10n.t('Deep Clean')
            );
            if (!choice) {
                return;
            }
            const deep = choice === vscode.l10n.t('Deep Clean');
            await beforeHostedCommand?.();
            const ws = getHostedWorkspace();
            if (ws) {
                const response = await fetch(`/api/clean?ws=${encodeURIComponent(ws)}`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ deep }),
                });
                const result = await response.json().catch(() => ({ ok: false, error: `HTTP ${response.status}` })) as HostedConvertResult;
                if (!result?.ok) {
                    const reason = typeof result?.error === 'string' ? result.error : result?.error?.message;
                    await vscode.window.showErrorMessage(vscode.l10n.t('Clean failed: {0}', reason || 'unknown error'));
                    return;
                }
            }
            const root = getWorkspaceFolder();
            if (root) {
                cleanProjectInBrowser(root, deep);
            }
            cleaned = true;
            await vscode.window.showInformationMessage(deep ? vscode.l10n.t('Deep clean completed') : vscode.l10n.t('Clean completed'));
        } catch (error) {
            await vscode.window.showErrorMessage(
                vscode.l10n.t('Clean failed: {0}', error instanceof Error ? error.message : String(error))
            );
        } finally {
            if (cleaned || activePanel) {
                void activePanel?.webview.postMessage({ command: 'operationComplete', operation: 'honeygui.simulation.clean' });
            }
        }
    });
    // 编译仿真：命令参数里带着工具栏勾选的阶段（见 Toolbar.handleSimulation）
    vscode.commands.registerCommand('honeygui.simulation', async (args?: { flow?: { convert?: boolean; codegen?: boolean; simulate?: boolean } }) => {
        const notify = (running: boolean) => {
            void activePanel?.webview.postMessage({ command: 'simulationStatus', isRunning: running });
        };
        try {
            if (!simulation) {
                throw new Error('Simulation is not available');
            }
            lastFlow = {
                convert: args?.flow?.convert ?? true,
                codegen: args?.flow?.codegen ?? true,
                simulate: args?.flow?.simulate ?? true,
            };
            await simulation.start(lastFlow, notify);
        } catch (error) {
            // 错误已显示在仿真窗口里，这里只复位工具栏忙碌态
            console.error('[simulation]', error);
        } finally {
            void activePanel?.webview.postMessage({ command: 'operationComplete', operation: 'honeygui.simulation' });
        }
    });
    vscode.commands.registerCommand('honeygui.simulation.stop', async () => {
        simulation?.stop();
        // 准备阶段被中止时也要复位工具栏：此时引擎还没启动，stop() 不会回调
        void activePanel?.webview.postMessage({ command: 'simulationStatus', isRunning: false });
        void activePanel?.webview.postMessage({ command: 'operationComplete', operation: 'honeygui.simulation.stop' });
    });

    // 资源面板「在系统文件管理器中打开」
    vscode.commands.registerCommand('revealFileInOS', async () => {
        await vscode.window.showInformationMessage(
            vscode.l10n.t('Opening folders in the system file manager is not available in the browser.')
        );
    });
}

/** 最小 ExtensionContext：DesignerPanel 只用到 extensionUri 与 globalState/workspaceState */
function createExtensionContext(): unknown {
    const memento = () => {
        const values = new Map<string, unknown>();
        return {
            get: <T>(key: string, defaultValue?: T) => (values.has(key) ? values.get(key) : defaultValue) as T,
            update: async (key: string, value: unknown) => { values.set(key, value); },
            keys: () => [...values.keys()],
        };
    };
    return {
        extensionUri: vscode.Uri.file('/extension'),
        extensionPath: '/extension',
        subscriptions: [] as vscode.Disposable[],
        globalState: memento(),
        workspaceState: memento(),
    };
}

export interface OpenedDesigner {
    panel: BrowserWebviewPanel;
    designer: DesignerPanel;
    projectRoot: string;
    hmlPath: string;
    dispose(): void;
}

/** 查找工程主 HML：project.json 的 mainHmlFile，否则 ui/ 下第一个 .hml */
export function findMainHml(projectRoot: string): string | undefined {
    try {
        const config = JSON.parse(fs.readFileSync(path.posix.join(projectRoot, 'project.json'), 'utf8') as string);
        if (typeof config.mainHmlFile === 'string') {
            const candidate = path.posix.join(projectRoot, config.mainHmlFile);
            if (fs.existsSync(candidate)) {
                return candidate;
            }
        }
    } catch {
        // project.json 缺失或损坏时退回扫描
    }
    const uiDir = path.posix.join(projectRoot, 'ui');
    if (!fs.existsSync(uiDir)) {
        return undefined;
    }
    const hmlFiles = (fs.readdirSync(uiDir, { recursive: true }) as string[])
        .filter(name => name.endsWith('.hml'))
        .sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b));
    return hmlFiles.length > 0 ? path.posix.join(uiDir, hmlFiles[0]) : undefined;
}

/**
 * 为工程创建设计器宿主。与 HmlEditorProvider.resolveCustomTextEditor 的顺序一致：
 * 先解析文档（不推送），等设计器发来 ready 后由 MessageHandler 推送 loadHml。
 * defaultMode：这个工程还没选过仿真方式时使用的方式（示例工程默认完整仿真）。
 * hosted：DSH 面板里宿主托管的工程——ws 是宿主机上的真实目录，flush 把页面里待写回的
 * 改动推到磁盘（宿主转换资源、编译前调用）。浏览器存储 / 本地文件夹工程不传。
 */
export async function openDesigner(
    projectRoot: string,
    hmlPath: string,
    stateKey: string,
    defaultMode: SimulationMode = 'preview',
    hosted?: { ws: string; flush(): Promise<void> },
): Promise<OpenedDesigner> {
    registerBrowserCommands();
    setWorkspaceFolder(projectRoot);
    setHostedWorkspace(hosted?.ws);
    beforeHostedCommand = hosted?.flush;
    simulationModeKey = `${SIMULATION_MODE_STORAGE_KEY}:${stateKey}`;
    simulation?.setMode(savedSimulationMode(defaultMode));

    const panel = new BrowserWebviewPanel(stateKey);
    activePanel = panel;
    const designer =new DesignerPanel(panel as unknown as import('vscode').WebviewPanel, createExtensionContext() as import('vscode').ExtensionContext);
    const document = await vscode.workspace.openTextDocument(vscode.Uri.file(hmlPath));
    await designer.loadFromDocument(document as unknown as import('vscode').TextDocument);

    const onFocus = () => panel.notifyViewStateChanged();
    globalThis.addEventListener('focus', onFocus);

    return {
        panel,
        designer,
        projectRoot,
        hmlPath,
        dispose() {
            globalThis.removeEventListener('focus', onFocus);
            if (activePanel === panel) {
                activePanel = undefined;
            }
            designer.dispose();
            setWorkspaceFolder(undefined);
            if (getHostedWorkspace() === hosted?.ws) {
                setHostedWorkspace(undefined);
                beforeHostedCommand = undefined;
            }
        },
    };
}
