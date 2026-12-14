import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { spawn, exec, ChildProcess } from 'child_process';

/**
 * 日志解析服务：调用外部 Realtek DebugAnalyzer 抓取/解码 trace。
 *
 * 插件不读串口、不解析 trace 格式，只负责：
 *   - 按需检查“工具 / ini / trace / 串口”，缺什么补什么，全部就地修复
 *   - 启动工具，跟踪它写出的 *.log 转发到输出面板
 *   - 管理会话状态（准备中 / 运行中 / 停止中），旧进程真正退出前不允许重启
 *
 * 配置归属：工具路径是本机配置（用户级）；trace 跟着固件走；日志端口单独记忆。
 * 项目不替用户指定可执行文件，也不修改用户的 default.ini。
 */

const POLL_INTERVAL_MS = 500;

/**
 * trace 与 ini 键的对应关系。
 *
 * 很多 ini 里写的是相对文件名，甚至和 SDK 实际文件名不同（`Patch.trace` → `boot_patch0.trace`、
 * `Stack_patch.h` → `stack_patch_log.h`），所以每个键给出候选文件名，按顺序回退。
 *
 * 只有 app.trace 是硬性要求：它决定模块名和文本能否解开。其余缺失只会让对应模块
 * 显示为原始数据，不影响 GUI 日志，因此只警告不阻断。
 */
const TRACE_KEYS: Array<{ iniKey: string; label: string; required: boolean; candidates: string[] }> = [
    { iniKey: 'AppTraceFile', label: 'app.trace', required: true, candidates: ['app.trace'] },
    { iniKey: 'PlatformTraceFile', label: 'platform.trace', required: false, candidates: ['Platform.trace'] },
    { iniKey: 'ROMTraceFile', label: 'ROM.trace', required: false, candidates: ['ROM.trace'] },
    { iniKey: 'UpperstackTraceFile', label: 'upperstack.trace', required: false, candidates: ['upperstack.trace', 'Upperstack.trace'] },
    { iniKey: 'PatchTraceFile', label: 'boot patch trace', required: false, candidates: ['boot_patch0.trace', 'Patch.trace'] },
    { iniKey: 'ROMIndexFile', label: 'ROM index', required: false, candidates: ['LOG1.h', 'Log1.h'] },
    { iniKey: 'PatchIndexFile', label: 'patch index', required: false, candidates: ['patch_log.h', 'Patch.h'] },
    { iniKey: 'StackPatchIndexFile', label: 'stack patch index', required: false, candidates: ['stack_patch_log.h', 'Stack_patch.h'] },
];

type SessionState = 'idle' | 'preparing' | 'running' | 'stopping';

interface ToolContext {
    /** DebugAnalyzer 所在目录，作为工作目录（需要同目录的 dll 与 ini） */
    dir: string;
    exe: string;
    configFile: string;
    outputDir: string;
    iniValue: (key: string) => string | undefined;
    /** 解析后的 trace 绝对路径，键为 iniKey */
    traces: Map<string, string>;
}

export class LogAnalyzerService implements vscode.Disposable {
    private outputChannel: vscode.OutputChannel;
    private process: ChildProcess | undefined;
    private timer: NodeJS.Timeout | undefined;
    private state: SessionState = 'idle';
    /** 每次启动递增；回调只处理自己所属的会话，避免旧进程退出时清掉新会话 */
    private sessionId = 0;
    /** 已转发到的位置：日志文件路径 → 字节偏移 */
    private offsets = new Map<string, number>();

    constructor(private context: vscode.ExtensionContext) {
        this.outputChannel = vscode.window.createOutputChannel('HoneyGUI Log');
    }

    registerCommands(): void {
        this.context.subscriptions.push(
            vscode.commands.registerCommand('honeygui.log.capture', () => this.capture()),
            vscode.commands.registerCommand('honeygui.log.stop', () => this.stop()),
            vscode.commands.registerCommand('honeygui.log.parseFile', () => this.parseFile()),
            vscode.commands.registerCommand('honeygui.log.menu', () => this.showMenu())
        );
    }

    /** 工具栏「日志」入口：先选任务，再按需补齐缺的配置 */
    private async showMenu(): Promise<void> {
        const items: Array<vscode.QuickPickItem & { run: () => Promise<void> | void }> = [
            {
                label: this.state === 'running'
                    ? `$(debug-stop) ${vscode.l10n.t('Stop log capture')}`
                    : `$(play) ${vscode.l10n.t('Capture and decode log')}`,
                description: this.state === 'running' ? vscode.l10n.t('running') : '',
                run: () => (this.state === 'running' ? this.stop() : this.capture()),
            },
            {
                label: `$(file-binary) ${vscode.l10n.t('Decode an existing .bin log')}`,
                description: vscode.l10n.t('no board needed'),
                run: () => this.parseFile(),
            },
            {
                label: `$(file-symlink-file) ${vscode.l10n.t('Change trace file')}`,
                description: this.context.workspaceState.get<string>('honeygui.log.appTrace') ? vscode.l10n.t('app.trace picked for this workspace') : '',
                run: () => this.changeTrace(),
            },
        ];
        const picked = await vscode.window.showQuickPick(items, {
            title: vscode.l10n.t('Log'),
            placeHolder: vscode.l10n.t('Pick a task'),
        });
        await picked?.run();
    }

    // ── 任务：实时抓取 ────────────────────────────────────────────────

    private async capture(): Promise<void> {
        if (this.state === 'running') {
            this.stop();
            return;
        }
        if (this.state !== 'idle') {
            // 停止中：等旧进程真正退出
            vscode.window.showInformationMessage(vscode.l10n.t('Still stopping the previous capture, try again in a moment.'));
            return;
        }

        this.state = 'preparing';
        try {
            const tool = await this.prepareTool();
            if (!tool) {
                return;
            }
            if (!(await this.checkTraces(tool))) {
                return;
            }
            const port = await this.pickLogPort(tool.iniValue);
            if (!port) {
                return;
            }

            this.prepareChannel();
            this.reportSetup(tool, port.port, port.baud, port.source);

            if (await this.isPortBusy(port.port)) {
                const message = vscode.l10n.t(
                    'Serial port {0} is in use by another program. Close it (SSCOM, PuTTY, ...) and try again.',
                    port.port
                );
                this.outputChannel.appendLine('');
                this.outputChannel.appendLine(message);
                vscode.window.showErrorMessage(message);
                return;
            }
            this.outputChannel.appendLine(vscode.l10n.t('Serial port {0} is free.', port.port));

            this.outputChannel.appendLine('');
            this.outputChannel.appendLine(
                vscode.l10n.t('Reset the board now so it prints the boot log; stop with "HoneyGUI: Stop Log Capture".')
            );
            this.outputChannel.appendLine('');

            this.startProcess(tool, [
                '-j0', '-fs',
                '-sp', port.port,
                '-br', String(port.baud),
                '-config', tool.configFile,
                '-fp', tool.outputDir,
                ...this.traceArgs(tool),
            ]);
        } finally {
            if (this.state === 'preparing') {
                this.state = 'idle';
            }
        }
    }

    // ── 任务：离线解析 ────────────────────────────────────────────────

    private async parseFile(): Promise<void> {
        if (this.state !== 'idle') {
            vscode.window.showWarningMessage(vscode.l10n.t('A log session is already running.'));
            return;
        }

        // 先选日志：用户取消时不必白走一遍工具/trace 检查，也先知道在为哪份日志配 trace
        const picked = await vscode.window.showOpenDialog({
            canSelectFiles: true,
            canSelectFolders: true,
            canSelectMany: false,
            title: vscode.l10n.t('Select a .bin file or a folder of .bin files to decode'),
            filters: { 'Raw log': ['bin'], 'All files': ['*'] },
        });
        if (!picked || picked.length === 0) {
            return;
        }
        const target = picked[0].fsPath;

        this.state = 'preparing';
        try {
            const tool = await this.prepareTool();
            if (!tool) {
                return;
            }
            if (!(await this.checkTraces(tool))) {
                return;
            }

            this.prepareChannel();
            this.reportSetup(tool, undefined, undefined, undefined);
            this.outputChannel.appendLine(
                vscode.l10n.t('Decoding {0}', target)
            );
            this.outputChannel.appendLine('');

            this.startProcess(tool, [
                '-j0', '-ff',
                '-bp', target,
                '-config', tool.configFile,
                '-fp', tool.outputDir,
                ...this.traceArgs(tool),
            ]);
        } finally {
            if (this.state === 'preparing') {
                this.state = 'idle';
            }
        }
    }

    private stop(): void {
        const child = this.process;
        if (!child) {
            return;
        }
        const wasStopping = this.state === 'stopping';
        this.state = 'stopping';
        if (!wasStopping) {
            this.outputChannel.appendLine(vscode.l10n.t('Stopping log capture...'));
        }

        // 先停转发：即使进程一时没退出，面板也不该继续滚动
        if (this.timer) {
            clearInterval(this.timer);
            this.timer = undefined;
        }

        try {
            if (process.platform === 'win32' && child.pid) {
                // DebugAnalyzer 会派生工作线程/子进程，kill() 经常无效，按进程树强杀
                exec(`taskkill /PID ${child.pid} /T /F`, { windowsHide: true }, () => undefined);
            } else {
                child.kill();
            }
        } catch {
            // 进程可能已退出，交给 close 回调处理
        }

        if (wasStopping) {
            return;
        }

        // 超时只提示，不回到空闲：旧进程还活着时重开会让两个实例抢串口，
        // 而且它的退出回调会误清新会话。真正的回收由 close 回调完成。
        setTimeout(() => {
            if (this.process === child && this.state === 'stopping') {
                this.outputChannel.appendLine(
                    vscode.l10n.t('DebugAnalyzer has not exited yet. Click stop again to force it.')
                );
            }
        }, 3000);
    }

    // ── 配置检查：工具 → ini → trace → 串口 ──────────────────────────

    /**
     * 找到可用的工具与 ini。验证通过后才写入用户级设置，
     * 因此不会出现“记住了一个不能用的路径”。
     */
    private async prepareTool(): Promise<ToolContext | undefined> {
        const cfg = vscode.workspace.getConfiguration('honeygui.log');
        const savedDir = (cfg.inspect<string>('debugAnalyzerDir')?.globalValue ?? '').trim();

        let dir = savedDir && fs.existsSync(path.join(savedDir, 'DebugAnalyzer.exe')) ? savedDir : '';
        if (!dir) {
            const chosen = await this.askForTool();
            if (!chosen) {
                return undefined;
            }
            dir = path.dirname(chosen);
        }

        const exe = path.join(dir, 'DebugAnalyzer.exe');
        let configFile = (cfg.inspect<string>('configFile')?.globalValue ?? '').trim();
        if (!configFile || !fs.existsSync(configFile)) {
            configFile = path.join(dir, 'default.ini');
        }
        if (!fs.existsSync(configFile)) {
            const chosen = await this.askForIni(dir);
            if (!chosen) {
                return undefined;
            }
            configFile = chosen;
        }

        // 全部验证通过再落盘
        if (dir !== savedDir) {
            await cfg.update('debugAnalyzerDir', dir, vscode.ConfigurationTarget.Global);
        }
        if (configFile !== (cfg.inspect<string>('configFile')?.globalValue ?? '')) {
            await cfg.update('configFile', configFile, vscode.ConfigurationTarget.Global);
        }

        const ini = this.readIni(configFile);
        const iniValue = (key: string): string | undefined => ini[key];

        const outputOverride = (cfg.inspect<string>('outputDir')?.globalValue ?? '').trim();
        const outputDir = outputOverride || iniValue('OutputDir') || path.join(this.context.globalStorageUri.fsPath, 'logs');
        fs.mkdirSync(outputDir, { recursive: true });

        // 相对文件名可能相对 DebugAnalyzer 目录，也可能相对 ini 里 ROMTraceFile 指向的 trace 目录
        const roots = [dir];
        const romRaw = iniValue('ROMTraceFile');
        if (romRaw && path.isAbsolute(romRaw)) {
            roots.push(path.dirname(romRaw));
        }

        const traces = new Map<string, string>();
        // 手选的 app.trace 按「工作区」记忆：换工程不会拿旧工程的 trace 顶掉新工程的 ini
        const appTraceOverride = (this.context.workspaceState.get<string>('honeygui.log.appTrace') ?? '').trim();
        for (const trace of TRACE_KEYS) {
            const raw = trace.iniKey === 'AppTraceFile'
                ? appTraceOverride || iniValue(trace.iniKey)
                : iniValue(trace.iniKey);
            const names = [...(raw ? [path.basename(raw)] : []), ...trace.candidates];
            const resolved = this.resolveTrace(raw, names, roots);
            if (resolved) {
                traces.set(trace.iniKey, resolved);
            }
        }

        return { dir, exe, configFile, outputDir, iniValue, traces };
    }

    /** 「更换 Trace」：清掉/替换本工作区记住的 app.trace */
    private async changeTrace(): Promise<void> {
        const picked = await vscode.window.showOpenDialog({
            canSelectFiles: true,
            canSelectFolders: false,
            canSelectMany: false,
            openLabel: vscode.l10n.t('Use this file'),
            title: vscode.l10n.t('Select app.trace from the same build as the firmware'),
            filters: { Trace: ['trace'] },
        });
        if (!picked || picked.length === 0) {
            return;
        }
        const chosen = picked[0].fsPath;
        await this.context.workspaceState.update('honeygui.log.appTrace', chosen);
        vscode.window.showInformationMessage(
            vscode.l10n.t('app.trace for this workspace: {0}', chosen)
        );
    }

    private async askForTool(): Promise<string | undefined> {
        const pick = await vscode.window.showInformationMessage(
            vscode.l10n.t('DebugAnalyzer is needed to decode the log. Pick DebugAnalyzer.exe once; it will be remembered.'),
            { modal: true },
            vscode.l10n.t('Choose DebugAnalyzer.exe'),
            vscode.l10n.t('I have not installed it')
        );
        if (pick === vscode.l10n.t('I have not installed it')) {
            vscode.window.showInformationMessage(
                vscode.l10n.t('Install DebugAnalyzer from the Realtek release, then click the log button again.')
            );
            return undefined;
        }
        if (pick !== vscode.l10n.t('Choose DebugAnalyzer.exe')) {
            return undefined;
        }

        const picked = await vscode.window.showOpenDialog({
            canSelectFiles: true,
            canSelectFolders: false,
            canSelectMany: false,
            openLabel: vscode.l10n.t('Use this file'),
            title: vscode.l10n.t('Select DebugAnalyzer.exe'),
            filters: { Executable: ['exe'] },
        });
        if (!picked || picked.length === 0) {
            return undefined;
        }
        const exe = picked[0].fsPath;
        if (path.basename(exe).toLowerCase() !== 'debuganalyzer.exe') {
            vscode.window.showWarningMessage(vscode.l10n.t('Pick DebugAnalyzer.exe itself, its DLLs must stay in the same folder.'));
            return undefined;
        }
        return exe;
    }

    /** 绝对路径直接用；相对名在每个候选根下按候选文件名逐个找 */
    private resolveTrace(raw: string | undefined, names: string[], roots: string[]): string | undefined {
        if (raw && path.isAbsolute(raw) && fs.existsSync(raw)) {
            return raw;
        }
        for (const root of roots) {
            for (const name of names) {
                const full = path.join(root, name);
                if (fs.existsSync(full)) {
                    return full;
                }
            }
        }
        return undefined;
    }

    private async askForIni(dir: string): Promise<string | undefined> {
        const picked = await vscode.window.showOpenDialog({
            canSelectFiles: true,
            canSelectFolders: false,
            canSelectMany: false,
            openLabel: vscode.l10n.t('Use this file'),
            title: vscode.l10n.t('{0} has no default.ini. Select the ini that holds the trace settings.', dir),
            filters: { Config: ['ini'] },
        });
        return picked && picked.length > 0 ? picked[0].fsPath : undefined;
    }

    /**
     * 检查 trace 文件是否都在。只判断“文件存在”，不声称“与固件匹配”——
     * 后者需要构建产物信息，当前没有可靠的来源。
     */
    private async checkTraces(tool: ToolContext): Promise<boolean> {
        const missingRequired: string[] = [];
        const missingOptional: string[] = [];
        for (const trace of TRACE_KEYS) {
            const resolved = tool.traces.get(trace.iniKey);
            if (resolved && fs.existsSync(resolved)) {
                continue;
            }
            (trace.required ? missingRequired : missingOptional).push(`${trace.label} (${trace.iniKey})`);
        }

        // 可选项缺失只影响对应模块的解码，不阻断 GUI 日志
        if (missingOptional.length > 0) {
            this.outputChannel.appendLine(
                vscode.l10n.t('Optional trace files not found, those modules will show raw data: {0}', missingOptional.join(', '))
            );
        }
        if (missingRequired.length === 0) {
            return true;
        }

        this.outputChannel.show(true);
        const missing = missingRequired;
        this.outputChannel.appendLine(vscode.l10n.t('Missing trace files: {0}', missing.join(', ')));
        const pick = await vscode.window.showWarningMessage(
            vscode.l10n.t('Missing trace files: {0}. They must come from the same build as the firmware.', missing.join(', ')),
            vscode.l10n.t('Choose app.trace'),
            vscode.l10n.t('Cancel')
        );
        if (pick !== vscode.l10n.t('Choose app.trace')) {
            return false;
        }
        const picked = await vscode.window.showOpenDialog({
            canSelectFiles: true,
            canSelectFolders: false,
            canSelectMany: false,
            openLabel: vscode.l10n.t('Use this file'),
            title: vscode.l10n.t('Select app.trace from the same build as the firmware'),
            filters: { Trace: ['trace'] },
        });
        if (!picked || picked.length === 0) {
            return false;
        }
        const chosen = picked[0].fsPath;
        tool.traces.set('AppTraceFile', chosen);
        await this.context.workspaceState.update('honeygui.log.appTrace', chosen);
        return true;
    }

    /** 日志端口单独记忆，不跟烧录端口混用；ini 里的端口只作为首次推荐 */
    private async pickLogPort(
        iniValue: (key: string) => string | undefined
    ): Promise<{ port: string; baud: number; source: string } | undefined> {
        const ports = await this.scanPorts();
        const baud = this.overrideNumber('baud', iniValue('BaudRate'), 2000000);
        const remembered = this.context.globalState.get<string>('honeygui.log.port');
        if (remembered && ports.includes(remembered)) {
            return { port: remembered, baud, source: vscode.l10n.t('last used') };
        }

        if (ports.length === 0) {
            vscode.window.showErrorMessage(vscode.l10n.t('No serial port found.'));
            return undefined;
        }

        const recommended = iniValue('SerialPortName');
        const items: vscode.QuickPickItem[] = ports.map((port) => ({
            label: port,
            description: port === recommended ? vscode.l10n.t('recommended (default.ini)') : '',
        }));
        const choice = await vscode.window.showQuickPick(items, {
            title: vscode.l10n.t('Serial port for log capture'),
            placeHolder: vscode.l10n.t('The port the board logs on (not the flash port)'),
        });
        if (!choice) {
            return undefined;
        }
        await this.context.globalState.update('honeygui.log.port', choice.label);
        return {
            port: choice.label,
            baud,
            source: choice.label === recommended ? 'default.ini' : vscode.l10n.t('selected'),
        };
    }

    // ── 进程与输出 ────────────────────────────────────────────────────

    private startProcess(tool: ToolContext, args: string[]): void {
        this.offsets.clear();
        const startedAt = Date.now();
        const session = ++this.sessionId;
        this.process = spawn(tool.exe, args, { cwd: tool.dir, windowsHide: true });
        this.state = 'running';

        this.process.stdout?.on('data', (data: Buffer) => this.relayToolOutput(data));
        this.process.stderr?.on('data', (data: Buffer) => this.relayToolOutput(data));
        this.process.on('error', (err) => {
            if (session !== this.sessionId) {
                return;
            }
            this.outputChannel.appendLine(vscode.l10n.t('Cannot run DebugAnalyzer: {0}', err.message));
            this.cleanup(session);
        });
        this.process.on('close', (code) => {
            // 旧会话的退出回调不能清掉新会话（例如停止超时后用户重新开始）
            if (session !== this.sessionId) {
                return;
            }
            this.relayNewLog(tool.outputDir, startedAt);
            this.outputChannel.appendLine('');
            this.outputChannel.appendLine(vscode.l10n.t('DebugAnalyzer exited with code {0}', String(code)));
            this.outputChannel.appendLine(vscode.l10n.t('Log files: {0}', tool.outputDir));
            this.cleanup(session);
        });

        this.timer = setInterval(() => this.relayNewLog(tool.outputDir, startedAt), POLL_INTERVAL_MS);
    }

    /** 只回收属于该会话的进程与定时器 */
    private cleanup(session: number): void {
        if (session !== this.sessionId) {
            return;
        }
        if (this.timer) {
            clearInterval(this.timer);
            this.timer = undefined;
        }
        this.process = undefined;
        this.state = 'idle';
    }

    private prepareChannel(): void {
        this.outputChannel.show(true);
        this.outputChannel.clear();
    }

    private reportSetup(tool: ToolContext, port: string | undefined, baud: number | undefined, source: string | undefined): void {
        this.outputChannel.appendLine(`> ${tool.exe}`);
        this.outputChannel.appendLine(vscode.l10n.t('Config: {0}', tool.configFile));
        if (port) {
            this.outputChannel.appendLine(
                vscode.l10n.t('Port: {0} @ {1} baud ({2})', port, String(baud ?? ''), source ?? '')
            );
        } else {
            this.outputChannel.appendLine(vscode.l10n.t('Mode: decode an existing .bin (no serial port)'));
        }
        this.outputChannel.appendLine(vscode.l10n.t('Output: {0}', tool.outputDir));
    }

    /** trace 参数用 ini 解析出的绝对路径传入，命令行优先于 ini */
    private traceArgs(tool: ToolContext): string[] {
        // 与 DebugAnalyzer CLI 手册对齐：-aa = App Trace，-apf = Platform Trace。
        // 不能把同一个文件同时当作两者，否则会盖掉 ini 里的 Platform Trace。
        // -bpt 属于双核（-cc 2）参数，单核用 -ap，不要重复传。
        const flagByKey: Record<string, string[]> = {
            AppTraceFile: ['-aa'],
            PlatformTraceFile: ['-apf'],
            ROMTraceFile: ['-ar'],
            UpperstackTraceFile: ['-aus'],
            PatchTraceFile: ['-ap'],
            ROMIndexFile: ['-ri'],
            PatchIndexFile: ['-pi'],
            StackPatchIndexFile: ['-spi'],
        };
        const args: string[] = [];
        for (const [key, flags] of Object.entries(flagByKey)) {
            const resolved = tool.traces.get(key);
            if (!resolved || !fs.existsSync(resolved)) {
                continue;
            }
            for (const flag of flags) {
                args.push(flag, resolved);
            }
        }
        return args;
    }

    private readIni(file: string): Record<string, string> {
        const result: Record<string, string> = {};
        try {
            for (const raw of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
                const line = raw.trim();
                if (!line || line.startsWith('[') || line.startsWith(';') || line.startsWith('#')) {
                    continue;
                }
                const eq = line.indexOf('=');
                if (eq <= 0) {
                    continue;
                }
                result[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
            }
        } catch {
            // 读不到就当作空配置
        }
        return result;
    }

    /** 面板里隐藏的模块标签，例如 "PATCH,MODULE_LOWERSTACK"；只影响显示 */
    private hiddenModules(): string[] {
        const raw = vscode.workspace.getConfiguration('honeygui.log').get<string>('hideModules', '');
        return raw
            .split(',')
            .map((tag) => tag.trim())
            .filter(Boolean);
    }

    private overrideNumber(setting: string, iniValue: string | undefined, fallback: number): number {
        const configured = vscode.workspace.getConfiguration('honeygui.log').get<number>(setting, 0);
        if (configured && configured > 0) {
            return configured;
        }
        const parsed = iniValue ? Number.parseInt(iniValue, 10) : NaN;
        return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
    }

    private scanPorts(): Promise<string[]> {
        return new Promise((resolve) => {
            if (process.platform !== 'win32') {
                resolve([]);
                return;
            }
            exec(
                'powershell -NoProfile -Command "[System.IO.Ports.SerialPort]::GetPortNames()"',
                { windowsHide: true },
                (err, stdout) => {
                    if (err) {
                        resolve([]);
                        return;
                    }
                    resolve(
                        stdout
                            .split(/\r?\n/)
                            .map((line) => line.trim())
                            .filter((line) => line.startsWith('COM'))
                    );
                }
            );
        });
    }

    /** 端口占用探测：能独占打开就是空闲 */
    private isPortBusy(port: string): Promise<boolean> {
        if (process.platform !== 'win32') {
            return Promise.resolve(false);
        }
        return new Promise((resolve) => {
            const script = `$p = New-Object System.IO.Ports.SerialPort '${port}'; try { $p.Open(); $p.Close(); 'free' } catch { 'busy' }`;
            exec(`powershell -NoProfile -Command "${script}"`, { windowsHide: true }, (err, stdout) => {
                if (err) {
                    resolve(false);
                    return;
                }
                resolve(stdout.trim() === 'busy');
            });
        });
    }

    private relayToolOutput(data: Buffer): void {
        data
            .toString()
            .split(/\r?\n/)
            .forEach((line) => {
                if (line.trim()) {
                    this.outputChannel.appendLine(line.trim());
                }
            });
    }

    /** 按字节偏移增量转发最新 .log 的新增内容 */
    private relayNewLog(outputDir: string, startedAt: number): void {
        let newest: { file: string; mtime: number } | undefined;
        try {
            for (const entry of fs.readdirSync(outputDir)) {
                if (!entry.toLowerCase().endsWith('.log')) {
                    continue;
                }
                const full = path.join(outputDir, entry);
                const stat = fs.statSync(full);
                if (stat.mtimeMs < startedAt - 2000) {
                    continue;
                }
                if (!newest || stat.mtimeMs > newest.mtime) {
                    newest = { file: full, mtime: stat.mtimeMs };
                }
            }
        } catch {
            return;
        }
        if (!newest) {
            return;
        }

        const offset = this.offsets.get(newest.file) ?? 0;
        try {
            const size = fs.statSync(newest.file).size;
            if (size <= offset) {
                return;
            }
            const buffer = Buffer.alloc(size - offset);
            const fd = fs.openSync(newest.file, 'r');
            try {
                fs.readSync(fd, buffer, 0, buffer.length, offset);
            } finally {
                fs.closeSync(fd);
            }
            this.offsets.set(newest.file, size);
            buffer
                .toString('utf8')
                .split(/\r?\n/)
                .forEach((line) => {
                    if (!line.trim()) {
                        return;
                    }
                    // 面板过滤只隐藏噪声；原始 .log / .bin 始终完整
                    const hidden = this.hiddenModules().some((tag) => line.includes(`[${tag}]`));
                    if (!hidden) {
                        this.outputChannel.appendLine(line);
                    }
                });
        } catch {
            // 文件可能正被写入而短暂不可读，下一轮再取
        }
    }

    dispose(): void {
        this.stop();
        this.outputChannel.dispose();
    }
}
