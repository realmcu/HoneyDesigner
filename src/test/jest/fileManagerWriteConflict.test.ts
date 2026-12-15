/**
 * FileManager 的写盘冲突闸：外部改过的 HML 不许被设计器静默覆盖。
 *
 * 用临时工程 + 真实文件跑三条分支：
 * - 磁盘被外部改过 → 不覆盖，设计器版本另存到 .honeygui/conflicts
 * - 用户选「用我的版本覆盖」→ 才写盘
 * - 磁盘没被改过 → 正常写，不弹框
 *
 * vscode 用替身：这里要验的是 FileManager 的判断与文件操作，不是 VS Code 本身。
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const warningChoices: string[] = [];
let warningCalls = 0;

jest.mock('vscode', () => {
    class EventEmitter<T> {
        private listeners: Array<(value: T) => void> = [];
        event = (listener: (value: T) => void) => {
            this.listeners.push(listener);
            return { dispose: () => undefined };
        };
        fire = (value: T) => this.listeners.forEach(listener => listener(value));
        dispose = () => { this.listeners = []; };
    }
    return {
        EventEmitter,
        Uri: { file: (fsPath: string) => ({ fsPath, scheme: 'file', path: fsPath }) },
        ViewColumn: { One: 1 },
        Range: class { constructor(..._args: unknown[]) {} },
        Position: class { constructor(..._args: unknown[]) {} },
        Selection: class { constructor(..._args: unknown[]) {} },
        RelativePattern: class { constructor(..._args: unknown[]) {} },
        Disposable: class { constructor(..._args: unknown[]) {} },
        l10n: {
            t: (message: string, ...args: unknown[]) =>
                message.replace(/\{(\d+)\}/g, (_all, index) => String(args[Number(index)])),
        },
        window: {
            showWarningMessage: jest.fn(async () => warningChoices.shift()),
            showErrorMessage: jest.fn(async () => undefined),
            showInformationMessage: jest.fn(async () => undefined),
            setStatusBarMessage: jest.fn(),
            createOutputChannel: () => ({
                appendLine: () => undefined,
                append: () => undefined,
                dispose: () => undefined,
                debug: () => undefined,
                info: () => undefined,
                warn: () => undefined,
                error: () => undefined,
                trace: () => undefined,
            }),
            createStatusBarItem: () => ({ show: () => undefined, hide: () => undefined, dispose: () => undefined }),
        },
        workspace: {
            workspaceFolders: [],
            fs: { stat: async () => ({}) },
            getConfiguration: () => ({ get: () => undefined }),
            createFileSystemWatcher: () => ({ onDidChange: () => ({ dispose: () => undefined }), dispose: () => undefined }),
            onDidChangeTextDocument: () => ({ dispose: () => undefined }),
            onDidSaveTextDocument: () => ({ dispose: () => undefined }),
            onDidChangeConfiguration: () => ({ dispose: () => undefined }),
            openTextDocument: async (uri: { fsPath: string }) => ({
                uri,
                getText: () => fs.readFileSync(uri.fsPath, 'utf-8'),
            }),
        },
    };
}, { virtual: true });

import { FileManager } from '../../designer/FileManager';

/** 一份最小的合法 HML；saveHml 不做解析（解析在 SaveManager 里），内容只要可区分即可 */
const designerContent = (mark: string) => `<hml><view><hg_view id="v_main">${mark}</hg_view></view></hml>\n`;

describe('FileManager 写盘冲突', () => {
    let projectRoot: string;
    let filePath: string;

    /**
     * 每个用例独立工程目录。saveManager 的 executeSave 直接写真实文件，
     * 用来模拟「事务内写盘成功」；不复制 VS Code 的 WorkspaceEdit 细节。
     */
    function createManager(baselineContent: string) {
        const written: string[] = [];
        const saveManager = {
            beginTransaction: () => 1,
            executeSave: async (target: string, content: string) => {
                written.push(content);
                fs.writeFileSync(target, content, 'utf-8');
            },
            promptSaveLocation: async () => null,
            getCurrentTransactionId: () => 0,
        };
        const manager = new FileManager(
            { webview: { postMessage: async () => true } } as never,
            { parseContent: () => ({}), currentDocument: null, serializeDocument: () => baselineContent } as never,
            saveManager as never,
        );
        const internals = manager as unknown as {
            _filePath?: string;
            _ownContentHash?: string;
            reloadFromContent: (content: string) => Promise<void>;
        };
        internals._filePath = filePath;
        // 模拟「打开文件时记下 baseline」
        internals._ownContentHash = require('../../designer/PendingWriteRegistry')
            .PendingWriteRegistry.hashContent(baselineContent);
        return { manager, written, internals };
    }

    beforeEach(() => {
        warningChoices.length = 0;
        warningCalls = 0;
        // 替身是模块级的，调用记录要按用例清零
        (require('vscode').window.showWarningMessage as jest.Mock).mockClear();
        projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hd-conflict-'));
        fs.mkdirSync(path.join(projectRoot, 'ui'), { recursive: true });
        fs.writeFileSync(path.join(projectRoot, 'project.json'), '{"name":"demo"}\n');
        filePath = path.join(projectRoot, 'ui', 'main.hml');
    });

    afterEach(() => {
        fs.rmSync(projectRoot, { recursive: true, force: true });
    });

    it('磁盘被外部改过：不覆盖，设计器版本另存到 .honeygui/conflicts', async () => {
        const aiContent = designerContent('<!-- written by AI -->');
        fs.writeFileSync(filePath, aiContent, 'utf-8'); // 外部写入

        const mine = designerContent('<!-- designer drag -->');
        const { manager, written } = createManager(designerContent('<!-- original -->'));
        // 点 Cancel / 关掉弹框：mock 无脚本时返回 undefined

        const saved = await manager.saveHml(mine);

        expect(saved).toBe(false);
        expect(written).toEqual([]); // 一个字节都没写
        expect(fs.readFileSync(filePath, 'utf-8')).toBe(aiContent); // 外部改动还在

        const conflictsDir = path.join(projectRoot, '.honeygui', 'conflicts');
        const copies = fs.readdirSync(conflictsDir);
        expect(copies).toHaveLength(1);
        expect(copies[0]).toMatch(/^main-.*\.hml$/);
        expect(fs.readFileSync(path.join(conflictsDir, copies[0]), 'utf-8')).toBe(mine);
    });

    it('冲突副本不落在 ui/，不会被当成设计文件', async () => {
        fs.writeFileSync(filePath, designerContent('<!-- AI -->'), 'utf-8');
        const { manager } = createManager(designerContent('<!-- original -->'));
        // 点 Cancel / 关掉弹框：mock 无脚本时返回 undefined

        await manager.saveHml(designerContent('<!-- mine -->'));

        const uiFiles = fs.readdirSync(path.join(projectRoot, 'ui')).filter(name => name.endsWith('.hml'));
        expect(uiFiles).toEqual(['main.hml']);
    });

    it('用户选「用我的版本覆盖」：写盘，外部改动被明确放弃', async () => {
        fs.writeFileSync(filePath, designerContent('<!-- AI -->'), 'utf-8');
        const mine = designerContent('<!-- mine -->');
        const { manager, written } = createManager(designerContent('<!-- original -->'));
        warningChoices.push('Overwrite With Mine');

        const saved = await manager.saveHml(mine);

        expect(saved).toBe(true);
        expect(written).toEqual([mine]);
        expect(fs.readFileSync(filePath, 'utf-8')).toBe(mine);
    });

    it('磁盘没被改过：正常写，不弹冲突框', async () => {
        const original = designerContent('<!-- original -->');
        fs.writeFileSync(filePath, original, 'utf-8');
        const mine = designerContent('<!-- mine -->');
        const { manager, written } = createManager(original);

        const saved = await manager.saveHml(mine);

        expect(saved).toBe(true);
        expect(written).toEqual([mine]);
        const vscode = require('vscode');
        expect(vscode.window.showWarningMessage).not.toHaveBeenCalled();
    });

    it('磁盘已经是这份内容：不写盘也不弹框', async () => {
        const same = designerContent('<!-- same -->');
        fs.writeFileSync(filePath, same, 'utf-8');
        const { manager, written } = createManager(designerContent('<!-- original -->'));

        const saved = await manager.saveHml(same);

        expect(saved).toBe(true);
        expect(written).toEqual([]);
        expect(require('vscode').window.showWarningMessage).not.toHaveBeenCalled();
    });

    it('自动保存遇到冲突并选择加载外部版本：不回「保存失败」回执', async () => {
        const aiContent = designerContent('<!-- AI -->');
        fs.writeFileSync(filePath, aiContent, 'utf-8');
        const mine = designerContent('<!-- mine -->');

        const messages: Array<{ command: string }> = [];
        const manager = new FileManager(
            { webview: { postMessage: async (message: { command: string }) => { messages.push(message); return true; } } } as never,
            {
                updateFromFrontendComponents: () => undefined,
                serializeDocument: () => mine,
                parseContent: () => ({}),
                currentDocument: null,
            } as never,
            { beginTransaction: () => 1, executeSave: async () => undefined, getCurrentTransactionId: () => 0 } as never,
        );
        const internals = manager as unknown as {
            _filePath?: string;
            _ownContentHash?: string;
            reloadFromContent: (content: string) => Promise<void>;
        };
        internals._filePath = filePath;
        internals._ownContentHash = require('../../designer/PendingWriteRegistry')
            .PendingWriteRegistry.hashContent(designerContent('<!-- original -->'));
        internals.reloadFromContent = async () => undefined;
        warningChoices.push('Load External Version');

        manager.queueDesignSave([], 1);
        await manager.flushPendingSave();

        // loadHml 已经把面板刷成外部版本；此时再发 hmlSaveFailed 会让 webview 标成未保存
        expect(messages.map(message => message.command)).not.toContain('hmlSaveFailed');
    });

    it('选择加载外部版本：面板按磁盘内容重画，不再弹保存失败', async () => {
        const aiContent = designerContent('<!-- AI -->');
        fs.writeFileSync(filePath, aiContent, 'utf-8');
        const { manager, internals } = createManager(designerContent('<!-- original -->'));
        const reloaded: string[] = [];
        internals.reloadFromContent = async (content: string) => { reloaded.push(content); };
        warningChoices.push('Load External Version');

        const saved = await manager.saveHml(designerContent('<!-- mine -->'));

        expect(saved).toBe(false); // 没写盘
        expect(reloaded).toEqual([aiContent]); // 但面板已切到外部版本
        expect(fs.readFileSync(filePath, 'utf-8')).toBe(aiContent);
    });
});
