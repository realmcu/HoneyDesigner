import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import { spawn, exec, ChildProcess } from 'child_process';
import { RunnerStatus, RunnerListener } from '../common/RunnerStatus';
import { EnvironmentChecker } from './EnvironmentChecker';
import { BuildManager } from './BuildManager';
import { CompilerDiagnostic, parseCompilerDiagnostics } from '../services/CompilerDiagnostics';
import { CodeGenerator } from '../services/CodeGenerator';
import { CodeGenerationService } from '../services/CodeGenerationService';
import { ProjectValidationReporter } from '../services/ProjectValidationReporter';
import { takeDroppedProtectedAreas } from '../codegen/protectedAreaReport';
import { HmlController } from '../hml/HmlController';
import { ProjectUtils } from '../utils/ProjectUtils';

/**
 * 仿真流程配置：可独立勾选的三个阶段
 */
export interface SimulationFlow {
    /** 资源转换 */
    convert?: boolean;
    /** 由 HML 生成 C 代码 */
    codegen?: boolean;
    /** 编译并运行仿真器 */
    simulate?: boolean;
    /**
     * 是否真的启动仿真器（仅 simulate 阶段生效，缺省 true）。
     *
     * 置为 false 时只做到编译为止，用于「编译检查」：AI 或 CI 只想知道代码能不能编过、
     * 错在哪一行，不需要弹出一个窗口，也不该占着进程。
     */
    run?: boolean;
    /**
     * 运行方式（仅在 simulate 阶段生效）
     * - task：以 VS Code 任务方式运行，输出进任务终端（默认）
     * - debug：以调试会话方式运行，支持断点、单步和变量查看
     *   只能调试引擎以外的代码（项目生成代码 / port 层），引擎预编译库不含调试信息
     */
    runMode?: 'task' | 'debug';
    /**
     * 只转换指定的资源分组（分组名）。undefined 表示全部。
     * 无分组的项目只有根资源，此参数无意义。
     */
    convertTargets?: string[];
}

/**
 * 编译仿真运行器
 * 负责完整的编译仿真流程
 */
export class SimulationRunner {
    private projectRoot: string;
    private sdkPath: string;
    private outputChannel: vscode.OutputChannel;
    private currentProcess: ChildProcess | null = null;
    private currentTask: vscode.TaskExecution | null = null; // 当前运行的任务
    private isRunning: boolean = false;
    private listener?: RunnerListener;
    private buildManager: BuildManager | null = null;
    private isManuallyStopped: boolean = false; // 标记是否手动停止
    private taskEndListener: vscode.Disposable | null = null; // 任务结束监听器
    private processMonitorInterval: NodeJS.Timeout | null = null; // 进程监听定时器
    private hasExited: boolean = false; // 标记是否已经处理过退出事件
    private isCancelled: boolean = false; // 标记是否已取消（用于中止启动流程）
    private debugSession: vscode.DebugSession | null = null; // 当前调试会话
    private debugSessionListener: vscode.Disposable | null = null; // 调试会话结束监听器
    /** 本次构建的原始输出（SCons / CMake / gcc），用于解析结构化诊断 */
    private buildLog: string[] = [];
    /** 是否把输出面板弹到前台；API 触发的构建不该抢焦点 */
    private showOutput: boolean = true;

    constructor(projectRoot: string, sdkPath: string, outputChannel: vscode.OutputChannel) {
        this.projectRoot = projectRoot;
        this.sdkPath = sdkPath;
        this.outputChannel = outputChannel;
    }

    /**
     * 本次构建的结构化诊断。
     *
     * 编译失败时调用方只能拿到一句 exit code，这里把它拆成
     * 「文件:行:列 严重级别 消息」。没有输出时返回空数组。
     */
    getDiagnostics(): CompilerDiagnostic[] {
        return parseCompilerDiagnostics(this.buildLog, this.projectRoot);
    }

    /** 仿真器所在的 build 目录：已准备过构建时取构建管理器的，否则按工程根推算 */
    getBuildDir(): string {
        return this.buildManager ? this.buildManager.getBuildDir() : path.join(this.projectRoot, 'build');
    }

    /**
     * 设置事件监听器
     */
    setListener(listener: RunnerListener): void {
        this.listener = listener;
    }

    /**
     * 启动编译仿真
     *
     * 流程由 flow 配置控制，可单独勾选以下三个阶段（默认全部启用）：
     * - convert: 资源转换（图片/字体/视频/3D/romfs）
     * - codegen: 由 HML 生成 C 代码
     * - simulate: 编译并运行仿真器
     * 未勾选的阶段不会执行。
     */
    async start(options?: { flow?: SimulationFlow; showOutput?: boolean }): Promise<void> {
        this.isCancelled = false;
        this.showOutput = options?.showOutput ?? true;
        const flow = {
            convert: options?.flow?.convert ?? true,
            codegen: options?.flow?.codegen ?? true,
            simulate: options?.flow?.simulate ?? true,
            run: options?.flow?.run ?? true,
            runMode: options?.flow?.runMode ?? 'task' as 'task' | 'debug',
            convertTargets: options?.flow?.convertTargets,
        };
        this.buildLog = [];
        // 需要准备 build 目录的场景：资源转换（产物输出）或仿真（编译）
        const needBuildDir = flow.convert || flow.simulate;

        try {
            this.listener?.onStart?.();

            const targetEngine = this.resolveTargetEngine();
            this.log(vscode.l10n.t('Target engine: {0}', targetEngine));

            if (targetEngine === 'lvgl') {
                if (flow.codegen) {
                    await this.generateCode();
                    this.throwIfCancelled();
                } else {
                    this.log(vscode.l10n.t('Skipping code generation'));
                }
                // LVGL 的资源转换在仿真流程内部统一完成
                if (flow.simulate) {
                    await this.startLvglSimulation(flow.runMode === 'debug', flow.run);
                    if (flow.run) {
                        this.isRunning = true;
                    }
                    this.listener?.onSuccess?.();
                } else if (flow.convert) {
                    this.log(vscode.l10n.t('LVGL converts resources during simulation; enable Simulate to convert.'));
                }
                return;
            }

            // 1. 环境检查（资源转换与仿真均依赖工具链）
            if (needBuildDir) {
                await this.checkEnvironment();
                this.throwIfCancelled();
            }

            // 2. 生成代码（所有 HML 文件）
            if (flow.codegen) {
                await this.generateCode();
                this.throwIfCancelled();
            } else {
                this.log(vscode.l10n.t('Skipping code generation'));
            }

            // 3. 准备 build 目录
            if (needBuildDir) {
                this.log(vscode.l10n.t('Preparing build environment...'));
                this.buildManager = new BuildManager(this.projectRoot, this.outputChannel);
                await this.buildManager.setupBuildDir();
                this.throwIfCancelled();
            }

            // 4. 资源转换
            if (flow.convert) {
                await this.buildManager!.convertAssets({ targets: flow.convertTargets });
                this.throwIfCancelled();
            } else {
                if (flow.simulate) {
                    const staleFont = await this.buildManager!.findStaleFontAsset();
                    if (staleFont) {
                        this.log(vscode.l10n.t('Font resources are missing or outdated. Converting resources: {0}', staleFont));
                        await this.buildManager!.convertAssets();
                        this.throwIfCancelled();
                    } else {
                        this.log(vscode.l10n.t('Skipping resource conversion'));
                    }
                } else {
                    this.log(vscode.l10n.t('Skipping resource conversion'));
                }
            }
            if (flow.simulate) {
                const staleFont = await this.buildManager!.findStaleFontAsset();
                if (staleFont) {
                    throw new Error(vscode.l10n.t('Font resources could not be prepared: {0}', staleFont));
                }
            }

            // 5. 编译并运行（仿真阶段）
            if (flow.simulate) {
                await this.buildManager!.copyGeneratedCode();
                this.throwIfCancelled();

                await this.compile();
                this.throwIfCancelled();

                if (!flow.run) {
                    // 只要编译结果：不启动仿真器，避免为一次检查占用窗口和进程
                    this.log(vscode.l10n.t('Compilation finished; the simulator was not started'));
                    this.listener?.onSuccess?.();
                    return;
                }

                // 运行方式：debug 走调试会话，其余走任务终端
                if (flow.runMode === 'debug') {
                    await this.runDebug();
                } else {
                    await this.run();
                }

                this.isRunning = true;
                this.listener?.onSuccess?.();
            } else {
                this.log(vscode.l10n.t('Build environment ready'));
            }
        } catch (error) {
            this.listener?.onError?.(error instanceof Error ? error : new Error(String(error)));
            throw error;
        }
    }

    /**
     * 检查是否已取消，若已取消则抛出异常
     */
    private throwIfCancelled(): void {
        if (this.isCancelled) {
            throw new Error('Simulation cancelled');
        }
    }

    /**
     * 停止仿真
     */
    async stop(): Promise<void> {
        this.isCancelled = true;
        this.isManuallyStopped = true;
        
        // 中止正在进行的编译
        if (this.buildManager) {
            this.buildManager.abort();
        }

        // 终止调试会话（调试运行方式）
        if (this.debugSession) {
            this.log(vscode.l10n.t('Stopping debug session...'));
            const session = this.debugSession;
            this.debugSession = null;
            // 先摘掉监听器，避免 stopDebugging 触发 onExit 造成重复提示
            if (this.debugSessionListener) {
                this.debugSessionListener.dispose();
                this.debugSessionListener = null;
            }
            this.hasExited = true;
            try {
                await vscode.debug.stopDebugging(session);
            } catch (err) {
                this.log(vscode.l10n.t('Failed to stop debug session: {0}', String(err)));
            }
        }

        // 终止任务
        if (this.currentTask) {
            this.log(vscode.l10n.t('Stopping simulator task...'));
            this.currentTask.terminate();
            this.currentTask = null;
        }
        
        // 清理任务监听器
        if (this.taskEndListener) {
            this.taskEndListener.dispose();
            this.taskEndListener = null;
        }
        
        // 兼容：如果有进程，也终止
        if (this.currentProcess && this.currentProcess.pid) {
            this.log(vscode.l10n.t('Stopping simulator process...'));
            
            try {
                if (process.platform === 'win32') {
                    exec(`taskkill /F /T /PID ${this.currentProcess.pid}`, { windowsHide: true }, (error) => {
                        if (error) {
                            this.log(vscode.l10n.t('taskkill error: {0}', error.message));
                        }
                    });
                } else {
                    try {
                        process.kill(-this.currentProcess.pid, 'SIGTERM');
                    } catch (err) {
                        this.currentProcess.kill('SIGTERM');
                    }
                }
                
                await new Promise<void>((resolve) => {
                    const timeout = setTimeout(() => {
                        if (this.currentProcess && this.currentProcess.pid) {
                            try {
                                if (process.platform === 'win32') {
                                    exec(`taskkill /F /T /PID ${this.currentProcess.pid}`, { windowsHide: true });
                                } else {
                                    try {
                                        process.kill(-this.currentProcess.pid, 'SIGKILL');
                                    } catch {
                                        this.currentProcess?.kill('SIGKILL');
                                    }
                                }
                            } catch (err) {
                                // 进程可能已经退出
                            }
                        }
                        resolve();
                    }, 2000);
                    
                    this.currentProcess?.once('exit', () => {
                        clearTimeout(timeout);
                        resolve();
                    });
                });
            } catch (err) {
                this.log(vscode.l10n.t('Failed to stop process: {0}', String(err)));
            }
            
            this.currentProcess = null;
        }
        
        this.log(vscode.l10n.t('Simulator stopped'));
        this.isRunning = false;
        this.isManuallyStopped = false;
    }

    /**
     * 获取状态
     */
    getStatus(): RunnerStatus {
        return {
            isRunning: this.isRunning
        };
    }

    /**
     * 检查环境
     */
    private async checkEnvironment(): Promise<void> {
        this.log(vscode.l10n.t('Checking build environment...'));

        const checker = new EnvironmentChecker();
        const result = await checker.checkAll();

        if (!result.success) {
            const guide = checker.getInstallGuide(result);
            throw new Error(guide);
        }

        this.log(vscode.l10n.t('Environment check passed'));
    }

    /**
     * 生成代码
     */
    private async generateCode(): Promise<void> {
        this.log(vscode.l10n.t('Generating C code (all views)...'));

        // 使用统一的代码生成器
        const codeGenerator = new CodeGenerator();
        takeDroppedProtectedAreas();
        const result = await codeGenerator.generate(this.projectRoot);

        // 保护区手写代码丢失不可恢复，仿真链路也要提示
        const dropped = takeDroppedProtectedAreas();
        if (dropped.length > 0) {
            CodeGenerationService.reportDroppedProtectedAreas(dropped);
            for (const entry of dropped) {
                this.log(vscode.l10n.t('Hand-written code dropped: {0}', `${entry.id}${entry.file ? ` (${entry.file})` : ''}`));
            }
        }

        // 整工程校验问题（跨文件 id 冲突、非法 C 标识符等）写进输出日志与问题面板，
        // 否则用户只能等到链接阶段看到一堆 multiple definition
        const issues = result.validationIssues ?? [];
        ProjectValidationReporter.shared.publish(this.projectRoot, issues);
        if (issues.length > 0) {
            this.log(vscode.l10n.t('Project validation found {0} problem(s):', issues.length));
            for (const issue of issues) {
                this.log(`  [${issue.severity}] ${issue.file}${issue.componentId ? ` (${issue.componentId})` : ''}: ${issue.message}`);
            }
        }

        if (!result.success) {
            throw new Error(result.errors?.[0]?.error || vscode.l10n.t('Code generation failed'));
        }

        this.log(vscode.l10n.t('Code generation completed: {0} files', result.totalFiles));

        // 校验 error 都是必然编译/链接失败的问题。代码已经写出来供查看，
        // 但不再做耗时的资源转换和编译
        const errorCount = issues.filter(issue => issue.severity === 'error').length;
        if (errorCount > 0) {
            throw new Error(vscode.l10n.t(
                'Build stopped: project validation found {0} error(s) that would fail compilation. See the Problems panel.',
                errorCount));
        }

        // 检测并提示清理孤立文件
        if (result.orphanedDesigns && result.orphanedDesigns.length > 0) {
            await CodeGenerationService.promptOrphanCleanup(this.projectRoot, result.orphanedDesigns);
        }
    }

    /**
     * 编译
     */
    private async compile(): Promise<void> {
        if (!this.buildManager) {
            throw new Error(vscode.l10n.t('Build manager is not initialized'));
        }

        try {
            await this.buildManager.compile(this.showOutput);
        } finally {
            // 失败时也要拿到输出，否则诊断为空、调用方还是只有 exit code
            this.buildLog.push(...this.buildManager.getCompileLog());
        }
    }

    /**
     * 运行仿真器（使用 Task API，在终端中显示输出并监听退出）
     */
    private async run(): Promise<void> {
        if (!this.buildManager) {
            throw new Error(vscode.l10n.t('Build manager is not initialized'));
        }

        const exePath = this.buildManager.getExecutablePath();
        const buildDir = this.buildManager.getBuildDir();
        
        this.log(vscode.l10n.t('Starting simulator: {0}', exePath));
        this.log(vscode.l10n.t('Working directory: {0}', buildDir));

        // 停止已有的仿真器
        if (this.currentTask || this.currentProcess) {
            await this.stop();
        }

        // 清掉上一次的检查端口文件：新进程起来后会重新写，避免读到旧端口
        try {
            fs.rmSync(path.join(buildDir, 'hd_inspect.port'), { force: true });
        } catch {
            // 文件不存在或删不掉都无所谓
        }

        // 创建一个 Shell Task 来运行仿真器
        const task = new vscode.Task(
            { type: 'shell' },
            vscode.TaskScope.Workspace,
            'HoneyGUI Simulator',
            'HoneyGUI',
            new vscode.ShellExecution(exePath, {
                cwd: buildDir,
                env: {
                    SDL_STDIO_REDIRECT: '0',
                    HONEYGUI_INSPECT_PORT: '0'
                }
            }),
            [] // 不需要 problem matcher
        );

        // 配置任务显示
        task.presentationOptions = {
            reveal: vscode.TaskRevealKind.Always,
            panel: vscode.TaskPanelKind.Dedicated,
            clear: false,
            showReuseMessage: false
        };

        // 监听任务结束事件
        this.hasExited = false;
        this.taskEndListener = vscode.tasks.onDidEndTask((e) => {
            if (e.execution === this.currentTask) {
                this.handleTaskEnd();
            }
        });

        // 执行任务
        this.currentTask = await vscode.tasks.executeTask(task);

        // 尝试获取进程 ID 并监听进程退出（更快响应）
        setTimeout(async () => {
            if (this.currentTask) {
                try {
                    // 获取任务的进程 ID
                    const processId = (this.currentTask as any).processId;
                    if (processId) {
                        this.log(vscode.l10n.t('Simulator process PID: {0}', processId));
                        this.startProcessMonitor(processId);
                    }
                } catch (err) {
                    // 如果无法获取进程 ID，依赖 onDidEndTask 事件
                    this.log(vscode.l10n.t('Cannot get process ID, falling back to task end events'));
                }
            }
        }, 500);

        this.log(vscode.l10n.t('Simulator started'));
        this.log(vscode.l10n.t('Hint: simulator output is shown in the terminal'));
    }

    /**
     * 以调试会话方式运行仿真器
     *
     * 依赖 ms-vscode.cpptools 提供的 cppdbg 调试器，未安装时给出提示而不是静默失败。
     * 调试能力边界：项目生成的 C 代码与 port 层由 -gdwarf-2 编译，可断点、单步、查看变量；
     * 引擎预编译库（libgui.a）不含调试信息，只能按其符号下断点并查看调用栈函数名。
     */
    private async runDebug(): Promise<void> {
        if (!this.buildManager) {
            throw new Error(vscode.l10n.t('Build manager is not initialized'));
        }

        await this.startDebugSession(
            this.buildManager.getExecutablePath(),
            this.buildManager.getBuildDir()
        );
    }

    /**
     * 启动调试会话（HoneyGUI 与 LVGL 共用）
     */
    private async startDebugSession(exePath: string, buildDir: string): Promise<void> {
        if (!fs.existsSync(exePath)) {
            throw new Error(vscode.l10n.t('Simulator executable not found: {0}', exePath));
        }

        // 调试器依赖检查
        await this.ensureDebuggerAvailable();

        const miDebuggerPath = await this.resolveGdbPath();
        if (!miDebuggerPath) {
            throw new Error(vscode.l10n.t('Cannot find gdb. Make sure the MinGW toolchain is on PATH.'));
        }

        this.log(vscode.l10n.t('Starting simulator in debug mode: {0}', exePath));
        this.log(vscode.l10n.t('Working directory: {0}', buildDir));
        this.log(vscode.l10n.t('Using gdb: {0}', miDebuggerPath));

        // 停止已有实例，避免两个仿真器抢同一个 SDL 窗口
        if (this.currentTask || this.currentProcess || this.debugSession) {
            await this.stop();
        }

        try {
            fs.rmSync(path.join(buildDir, 'hd_inspect.port'), { force: true });
        } catch {
            // 文件不存在或删不掉都无所谓
        }

        const config: vscode.DebugConfiguration = {
            type: 'cppdbg',
            request: 'launch',
            name: vscode.l10n.t('HoneyGUI Simulator'),
            program: exePath,
            cwd: buildDir,
            MIMode: 'gdb',
            miDebuggerPath,
            externalConsole: false,
            environment: [
                { name: 'SDL_STDIO_REDIRECT', value: '0' },
                { name: 'HONEYGUI_INSPECT_PORT', value: '0' }
            ],
            setupCommands: [
                { description: 'Enable pretty-printing', text: '-enable-pretty-printing', ignoreFailures: true }
            ]
        };

        this.hasExited = false;

        // 先监听会话启动，避免 startDebugging 返回后到赋值之间会话就结束的竞态
        const sessionPromise = new Promise<vscode.DebugSession | null>((resolve) => {
            const startListener = vscode.debug.onDidStartDebugSession((session) => {
                if (session.type === config.type && session.name === config.name) {
                    startListener.dispose();
                    resolve(session);
                }
            });
            // 兜底：适配器迟迟不建立会话时不无限等待
            setTimeout(() => {
                startListener.dispose();
                resolve(vscode.debug.activeDebugSession ?? null);
            }, 15000);
        });

        const started = await vscode.debug.startDebugging(undefined, config);
        if (!started) {
            throw new Error(vscode.l10n.t('Failed to start debug session. Check the C/C++ extension output for details.'));
        }

        this.debugSession = await sessionPromise;
        if (!this.debugSession) {
            throw new Error(vscode.l10n.t('Failed to start debug session. Check the C/C++ extension output for details.'));
        }

        this.debugSessionListener = vscode.debug.onDidTerminateDebugSession((session) => {
            if (session === this.debugSession) {
                this.handleDebugSessionEnd();
            }
        });

        this.log(vscode.l10n.t('Debug session started'));
        this.log(vscode.l10n.t('Hint: simulator output and program logs are shown in the Debug Console and stay available after stopping'));
    }

    /**
     * 检查 cppdbg 调试器是否可用，不可用时引导安装
     */
    private async ensureDebuggerAvailable(): Promise<void> {
        const debuggerAvailable = vscode.extensions.getExtension('ms-vscode.cpptools');
        if (debuggerAvailable) {
            return;
        }

        const install = vscode.l10n.t('Install');
        const choice = await vscode.window.showWarningMessage(
            vscode.l10n.t('Debugging the simulator requires the C/C++ extension (ms-vscode.cpptools).'),
            install
        );

        if (choice !== install) {
            throw new Error(vscode.l10n.t('Debugging cancelled: the C/C++ extension is required.'));
        }

        try {
            await vscode.commands.executeCommand('workbench.extensions.installExtension', 'ms-vscode.cpptools');
        } catch (error) {
            throw new Error(
                vscode.l10n.t('Failed to install the C/C++ extension: {0}', error instanceof Error ? error.message : String(error))
            );
        }

        throw new Error(vscode.l10n.t('C/C++ extension installed. It takes effect after VS Code reloads; run again afterwards.'));
    }

    /**
     * 解析 gdb 路径：优先 PATH，其次与 gcc 同目录（menu_config.py 也要求 gcc 在 PATH）
     */
    private async resolveGdbPath(): Promise<string | null> {
        const candidates = ['gdb'];
        const gccPath = await this.whichCommand('gcc');
        if (gccPath) {
            const dir = path.dirname(gccPath);
            candidates.push(path.join(dir, process.platform === 'win32' ? 'gdb.exe' : 'gdb'));
        }

        for (const candidate of candidates) {
            const resolved = await this.whichCommand(candidate);
            if (resolved) {
                return resolved;
            }
        }

        return null;
    }

    /**
     * 在 PATH 中查找可执行文件，返回绝对路径；找不到返回 null
     */
    private async whichCommand(command: string): Promise<string | null> {
        return new Promise((resolve) => {
            const probe = process.platform === 'win32' ? `where ${command}` : `command -v ${command}`;
            exec(probe, { windowsHide: true }, (error, stdout) => {
                if (error || !stdout) {
                    resolve(null);
                    return;
                }
                const first = stdout.split(/\r?\n/).map(line => line.trim()).find(line => line.length > 0);
                resolve(first ?? null);
            });
        });
    }

    /**
     * 处理调试会话结束
     */
    private handleDebugSessionEnd(): void {
        if (this.hasExited) {
            return;
        }
        this.hasExited = true;

        const wasManuallyStopped = this.isManuallyStopped;
        this.log(vscode.l10n.t('Debug session ended'));
        this.debugSession = null;
        this.isRunning = false;

        if (this.debugSessionListener) {
            this.debugSessionListener.dispose();
            this.debugSessionListener = null;
        }

        this.listener?.onExit?.(wasManuallyStopped ? null : 0);
    }

    /**
     * 启动 LVGL 仿真（基于 honeygui-design/lvgl-pc）
     */
    private async startLvglSimulation(debug: boolean = false, run: boolean = true): Promise<void> {
        const lvglPcRoot = this.getLvglPcRoot();
        this.log(vscode.l10n.t('Using LVGL PC project: {0}', lvglPcRoot));

        if (!fs.existsSync(lvglPcRoot)) {
            throw new Error(vscode.l10n.t('LVGL PC project does not exist: {0}', lvglPcRoot));
        }

        const cmakeLists = path.join(lvglPcRoot, 'CMakeLists.txt');
        if (!fs.existsSync(cmakeLists)) {
            throw new Error(vscode.l10n.t('LVGL PC project is incomplete, CMakeLists.txt is missing: {0}', cmakeLists));
        }

        this.syncLvglGeneratedCode(lvglPcRoot);

        const lvglHeader = path.join(lvglPcRoot, 'lvgl-lib', 'include', 'lvgl', 'lvgl.h');
        if (!fs.existsSync(lvglHeader)) {
            throw new Error(vscode.l10n.t('Prebuilt LVGL library not found. Run scripts\\build-lvgl-lib.cmd in the lvgl-pc directory first.'));
        }

        if (this.shouldRebuildLvglLib(lvglPcRoot)) {
            throw new Error(vscode.l10n.t('lv_conf.h does not match the prebuilt library. Run scripts\\build-lvgl-lib.cmd in the lvgl-pc directory to rebuild first.'));
        }

        // 获取项目分辨率
        const config = ProjectUtils.loadProjectConfig(this.projectRoot);
        const { width, height } = ProjectUtils.parseResolution(config.resolution);
        this.log(vscode.l10n.t('Using resolution: {0}x{1}', width, height));

        this.log(vscode.l10n.t('Configuring LVGL PC CMake project...'));
        const cmakeArgs = [`-DLCD_WIDTH=${width}`, `-DLCD_HEIGHT=${height}`, '-S', '.', '-B', 'build'];
        if (process.platform === 'win32') {
            // 显式固定为 MinGW 的 gcc/g++，避免 cmake 默认探测到 PATH 上其它工具链的
            // cc.exe（如 runner 预装的不同版本 GCC），导致 C/C++ 编译器版本不一致而链接失败
            cmakeArgs.unshift('-G', 'MinGW Makefiles', '-DCMAKE_C_COMPILER=gcc', '-DCMAKE_CXX_COMPILER=g++');
        }
        // 调试运行需要可执行文件本身带调试信息；预编译的 liblvgl.a 不含调试信息
        if (debug) {
            cmakeArgs.push('-DCMAKE_BUILD_TYPE=Debug');
        }
        // 传递 FFmpeg 路径（从环境变量 FFMPEG_ROOT 获取）
        const ffmpegRoot = process.env.FFMPEG_ROOT;
        if (ffmpegRoot) {
            cmakeArgs.push(`-DFFMPEG_ROOT=${ffmpegRoot}`);
            this.log(vscode.l10n.t('FFmpeg path: {0}', ffmpegRoot));
        }
        await this.runCommand('cmake', cmakeArgs, lvglPcRoot, vscode.l10n.t('CMake configuration failed'));

        this.log(vscode.l10n.t('Building LVGL PC project...'));
        await this.runCommand('cmake', ['--build', 'build', '-j4'], lvglPcRoot, vscode.l10n.t('LVGL PC build failed'));

        this.syncLvglAssetsToBuild(lvglPcRoot);

        if (!run) {
            this.log(vscode.l10n.t('Compilation finished; the simulator was not started'));
            return;
        }

        const exeName = process.platform === 'win32' ? 'lvgl_pc.exe' : 'lvgl_pc';
        const exePath = path.join(lvglPcRoot, 'build', exeName);
        if (!fs.existsSync(exePath)) {
            throw new Error(vscode.l10n.t('LVGL executable not found: {0}', exePath));
        }

        if (debug) {
            await this.startDebugSession(exePath, path.join(lvglPcRoot, 'build'));
            return;
        }

        await this.runTaskExecutable(exePath, path.join(lvglPcRoot, 'build'), 'LVGL PC Simulator', 'LVGL');
    }

    /**
     * 获取当前项目目标引擎
     */
    private resolveTargetEngine(): 'honeygui' | 'lvgl' {
        const config = ProjectUtils.loadProjectConfig(this.projectRoot);
        return config.targetEngine === 'lvgl' ? 'lvgl' : 'honeygui';
    }

    /**
     * 解析 LVGL PC 工程目录（位于扩展根目录下的 lvgl-pc）
     */
    private getLvglPcRoot(): string {
        return path.join(__dirname, '..', '..', '..', 'lvgl-pc');
    }

    private shouldRebuildLvglLib(lvglPcRoot: string): boolean {
        const sourceConf = path.join(lvglPcRoot, 'lv_conf.h');
        const builtConf = path.join(lvglPcRoot, 'lvgl-lib', 'include', 'lvgl', 'lv_conf.h');

        if (!fs.existsSync(sourceConf) || !fs.existsSync(builtConf)) {
            return true;
        }

        try {
            const sourceContent = fs.readFileSync(sourceConf, 'utf-8');
            const builtContent = fs.readFileSync(builtConf, 'utf-8');
            return sourceContent !== builtContent;
        } catch {
            return true;
        }
    }

    private syncLvglGeneratedCode(lvglPcRoot: string): void {
        const sourceDir = path.join(this.projectRoot, 'src', 'lvgl');
        const targetDir = path.join(lvglPcRoot, 'src', 'generated');

        if (!fs.existsSync(sourceDir)) {
            throw new Error(vscode.l10n.t('LVGL generated code directory not found: {0}. Run create ccode files or Simulate first.', sourceDir));
        }

        fs.mkdirSync(targetDir, { recursive: true });

        // 清理目标目录中的旧文件（包括子目录）
        this.cleanGeneratedDir(targetDir);

        const copiedFiles: string[] = [];
        this.copyGeneratedFilesRecursive(sourceDir, targetDir, copiedFiles);

        if (!copiedFiles.includes('lvgl_generated_ui.c') || !copiedFiles.includes('lvgl_generated_ui.h')) {
            throw new Error(vscode.l10n.t('LVGL entry files are missing (lvgl_generated_ui.c/h). Check the code generation result.'));
        }

        this.log(vscode.l10n.t('Synced LVGL generated code: {0} files', copiedFiles.length));
    }

    /**
     * 清理生成目录中的旧 C/H 文件
     */
    private cleanGeneratedDir(targetDir: string): void {
        if (!fs.existsSync(targetDir)) {
            return;
        }

        const entries = fs.readdirSync(targetDir, { withFileTypes: true });
        for (const entry of entries) {
            const fullPath = path.join(targetDir, entry.name);
            if (entry.isDirectory()) {
                // 递归清理子目录
                this.cleanGeneratedDir(fullPath);
                // 如果子目录为空，删除它
                try {
                    const remaining = fs.readdirSync(fullPath);
                    if (remaining.length === 0) {
                        fs.rmdirSync(fullPath);
                    }
                } catch {
                    // 忽略删除错误
                }
            } else if (entry.name.endsWith('.c') || entry.name.endsWith('.h')) {
                fs.rmSync(fullPath, { force: true });
            }
        }
    }

    /**
     * 递归复制生成的 C/H 文件（包括子目录如 fonts/）
     */
    private copyGeneratedFilesRecursive(sourceDir: string, targetDir: string, copiedFiles: string[]): void {
        const entries = fs.readdirSync(sourceDir, { withFileTypes: true });
        for (const entry of entries) {
            const sourcePath = path.join(sourceDir, entry.name);
            const targetPath = path.join(targetDir, entry.name);

            if (entry.isDirectory()) {
                // 递归复制子目录
                fs.mkdirSync(targetPath, { recursive: true });
                this.copyGeneratedFilesRecursive(sourcePath, targetPath, copiedFiles);
            } else if (entry.name.endsWith('.c') || entry.name.endsWith('.h')) {
                fs.copyFileSync(sourcePath, targetPath);
                copiedFiles.push(entry.name);
            }
        }
    }

    private syncLvglAssetsToBuild(lvglPcRoot: string): void {
        const sourceAssetsDir = path.join(this.projectRoot, 'assets');
        const buildAssetsDir = path.join(lvglPcRoot, 'build', 'assets');

        // Sync assets directory (GIF/Video need FS_STDIO access)
        if (fs.existsSync(sourceAssetsDir)) {
            if (fs.existsSync(buildAssetsDir)) {
                fs.rmSync(buildAssetsDir, { recursive: true, force: true });
            }
            this.copyDirectoryRecursive(sourceAssetsDir, buildAssetsDir);
            this.log(vscode.l10n.t('Synced assets to LVGL build directory: {0}', buildAssetsDir));
        } else {
            this.log(vscode.l10n.t('Project assets directory not found, skipping asset sync: {0}', sourceAssetsDir));
        }

        // Sync romfs.bin for external-bin deployment mode
        const sourceRomfsBin = path.join(this.projectRoot, 'build', 'romfs.bin');
        const targetRomfsBin = path.join(lvglPcRoot, 'build', 'romfs.bin');
        
        if (fs.existsSync(sourceRomfsBin)) {
            fs.mkdirSync(path.dirname(targetRomfsBin), { recursive: true });
            fs.copyFileSync(sourceRomfsBin, targetRomfsBin);
            this.log(vscode.l10n.t('Synced romfs.bin to LVGL build directory: {0}', targetRomfsBin));
        }
    }

    private copyDirectoryRecursive(sourceDir: string, targetDir: string): void {
        fs.mkdirSync(targetDir, { recursive: true });

        const entries = fs.readdirSync(sourceDir, { withFileTypes: true });
        for (const entry of entries) {
            const sourcePath = path.join(sourceDir, entry.name);
            const targetPath = path.join(targetDir, entry.name);

            if (entry.isDirectory()) {
                this.copyDirectoryRecursive(sourcePath, targetPath);
            } else if (entry.name.toLowerCase().endsWith('.svg')) {
                // SVG 预处理：将 style 属性展开为独立的 presentation attributes
                // LVGL SVG 解析器 (SVG Tiny 1.2) 不支持 CSS style 属性
                const content = fs.readFileSync(sourcePath, 'utf-8');
                const processed = this.preprocessSvgForLvgl(content);
                fs.writeFileSync(targetPath, processed, 'utf-8');
            } else {
                fs.copyFileSync(sourcePath, targetPath);
            }
        }
    }

    /**
     * 预处理 SVG 文件以兼容 LVGL SVG Tiny 1.2 解析器
     * - 将 style="fill:#fff;stroke:none;..." 展开为 fill="#fff" stroke="none" ...
     * - 移除 LVGL 不支持的命名空间属性 (inkscape:, sodipodi:)
     * - 移除 sodipodi:namedview 等非标准元素
     * - 当 stroke=none 时移除所有 stroke 相关属性
     */
    private preprocessSvgForLvgl(svgContent: string): string {
        let result = svgContent;

        // 移除 sodipodi:namedview 整个元素（Inkscape 特有）
        result = result.replace(/<sodipodi:namedview[\s\S]*?\/>/g, '');
        result = result.replace(/<sodipodi:namedview[\s\S]*?<\/sodipodi:namedview>/g, '');

        // 移除 inkscape/sodipodi 命名空间属性
        result = result.replace(/\s+(inkscape|sodipodi):[a-zA-Z-]+="[^"]*"/g, '');

        // 移除命名空间声明
        result = result.replace(/\s+xmlns:(inkscape|sodipodi)="[^"]*"/g, '');

        // 展开 style 属性为独立的 presentation attributes
        result = result.replace(/\sstyle="([^"]*)"/g, (_match, styleStr: string) => {
            const props = new Map<string, string>();
            styleStr.split(';')
                .map(s => s.trim())
                .filter(s => s.length > 0)
                .forEach(s => {
                    const colonIdx = s.indexOf(':');
                    if (colonIdx >= 0) {
                        props.set(s.substring(0, colonIdx).trim(), s.substring(colonIdx + 1).trim());
                    }
                });

            // 如果 stroke 为 none，移除所有 stroke 相关属性
            // (LVGL bug: stroke-opacity 会覆盖 stroke="none" 设置的 opa=0)
            if (props.get('stroke') === 'none') {
                props.delete('stroke');
                props.delete('stroke-width');
                props.delete('stroke-linecap');
                props.delete('stroke-linejoin');
                props.delete('stroke-miterlimit');
                props.delete('stroke-dasharray');
                props.delete('stroke-dashoffset');
                props.delete('stroke-opacity');
            }

            // 同理，fill="none" 时移除 fill-opacity 避免覆盖
            if (props.get('fill') === 'none') {
                props.delete('fill-opacity');
            }

            const attrs = Array.from(props.entries())
                .map(([prop, val]) => `${prop}="${val}"`)
                .join(' ');
            return attrs ? ' ' + attrs : '';
        });

        return result;
    }

    /**
     * 运行命令并将输出写入日志
     */
    private async runCommand(cmd: string, args: string[], cwd: string, errorPrefix: string): Promise<void> {
        await new Promise<void>((resolve, reject) => {
            const child = spawn(cmd, args, {
                cwd,
                shell: false,
                windowsHide: true
            });

            const collect = (data: Buffer): void => {
                for (const line of data.toString().split('\n')) {
                    const trimmed = line.trim();
                    if (!trimmed) {
                        continue;
                    }
                    // 编译器把诊断写到 stderr，构建器把汇总写到 stdout，两边都要留
                    this.buildLog.push(trimmed);
                    this.log(trimmed);
                }
            };

            child.stdout?.on('data', collect);
            child.stderr?.on('data', collect);

            child.on('error', (err) => {
                reject(new Error(`${errorPrefix}: ${err.message}`));
            });

            child.on('exit', (code) => {
                if (code === 0) {
                    resolve();
                } else {
                    reject(new Error(vscode.l10n.t('{0}, exit code: {1}', errorPrefix, String(code))));
                }
            });
        });
    }

    /**
     * 使用 Task API 启动可执行程序并监听退出
     */
    private async runTaskExecutable(exePath: string, cwd: string, taskName: string, taskSource: string): Promise<void> {
        this.log(vscode.l10n.t('Starting simulator: {0}', exePath));
        this.log(vscode.l10n.t('Working directory: {0}', cwd));

        if (this.currentTask || this.currentProcess) {
            await this.stop();
        }

        const task = new vscode.Task(
            { type: 'shell' },
            vscode.TaskScope.Workspace,
            taskName,
            taskSource,
            new vscode.ShellExecution(exePath, {
                cwd,
                env: {
                    SDL_STDIO_REDIRECT: '0'
                }
            }),
            []
        );

        task.presentationOptions = {
            reveal: vscode.TaskRevealKind.Always,
            panel: vscode.TaskPanelKind.Dedicated,
            clear: false,
            showReuseMessage: false
        };

        this.hasExited = false;
        this.taskEndListener = vscode.tasks.onDidEndTask((e) => {
            if (e.execution === this.currentTask) {
                this.handleTaskEnd();
            }
        });

        this.currentTask = await vscode.tasks.executeTask(task);

        setTimeout(async () => {
            if (this.currentTask) {
                try {
                    const processId = (this.currentTask as any).processId;
                    if (processId) {
                        this.log(vscode.l10n.t('Simulator process PID: {0}', processId));
                        this.startProcessMonitor(processId);
                    }
                } catch {
                    this.log(vscode.l10n.t('Cannot get process ID, falling back to task end events'));
                }
            }
        }, 500);

        this.log(vscode.l10n.t('Simulator started'));
        this.log(vscode.l10n.t('Hint: simulator output is shown in the terminal'));
    }

    /**
     * 处理任务结束
     */
    private handleTaskEnd(): void {
        if (this.hasExited) {
            return; // 已经处理过退出事件
        }
        this.hasExited = true;

        const wasManuallyStopped = this.isManuallyStopped;
        this.log(vscode.l10n.t('Simulator task ended'));
        this.currentTask = null;
        this.isRunning = false;
        
        // 清理监听器
        if (this.taskEndListener) {
            this.taskEndListener.dispose();
            this.taskEndListener = null;
        }
        
        // 清理进程监听器
        if (this.processMonitorInterval) {
            clearInterval(this.processMonitorInterval);
            this.processMonitorInterval = null;
        }
        
        // 通知监听器仿真已退出
        this.listener?.onExit?.(wasManuallyStopped ? null : 0);
    }

    /**
     * 监听进程是否还在运行（更快响应进程退出）
     */
    private startProcessMonitor(pid: number): void {
        this.processMonitorInterval = setInterval(() => {
            try {
                // 发送信号 0 来检查进程是否存在
                process.kill(pid, 0);
                // 进程还在运行
            } catch (err) {
                // 进程已退出，立即处理
                this.handleTaskEnd();
            }
        }, 100); // 每 100ms 检查一次，快速响应
    }

    /**
     * 输出日志
     */
    private log(message: string): void {
        this.listener?.onLog?.(message);
    }

    /**
     * 清理编译产物
     * @param deep 是否深度清理
     */
    async clean(deep: boolean = false): Promise<void> {
        this.log(deep ? vscode.l10n.t('Starting deep clean...') : vscode.l10n.t('Starting build artifact clean...'));

        // 清理 build 目录（包含所有编译产物和转换后的资源）
        const buildDir = path.join(this.projectRoot, 'build');
        if (fs.existsSync(buildDir)) {
            this.log(vscode.l10n.t('Cleaning build directory: {0}', buildDir));
            await this.removeDirectoryWithRetry(buildDir, 5, 500);
        }

        if (deep) {
            // 深度清理：清理 src 目录，但保留 user/ 和 callbacks/ 子目录，以及入口文件
            const srcDir = path.join(this.projectRoot, 'src');
            if (fs.existsSync(srcDir)) {
                const preserveDirs = ['user', 'callbacks'];
                // 入口文件 {ProjectName}Entry.c 含有 @protected 保护区，深度清理时需保留以免丢失用户代码
                const projectConfig = ProjectUtils.loadProjectConfig(this.projectRoot);
                const preserveFiles = [`${projectConfig.name || 'HoneyGUI'}Entry.c`];
                const entries = fs.readdirSync(srcDir, { withFileTypes: true });
                for (const entry of entries) {
                    if (preserveDirs.includes(entry.name)) {
                        this.log(vscode.l10n.t('Preserving directory: src/{0}', entry.name));
                        continue;
                    }
                    if (preserveFiles.includes(entry.name)) {
                        this.log(vscode.l10n.t('Preserving entry file: src/{0}', entry.name));
                        continue;
                    }
                    const fullPath = path.join(srcDir, entry.name);
                    this.log(vscode.l10n.t('Cleaning: src/{0}', entry.name));
                    if (entry.isDirectory()) {
                        await this.removeDirectoryWithRetry(fullPath, 5, 500);
                    } else {
                        fs.rmSync(fullPath, { force: true });
                    }
                }
            }
        } else {
            // 普通清理：只清理 src/ui 目录
            const uiDir = path.join(this.projectRoot, 'src', 'ui');
            if (fs.existsSync(uiDir)) {
                this.log(vscode.l10n.t('Cleaning src/ui directory: {0}', uiDir));
                await this.removeDirectoryWithRetry(uiDir, 5, 500);
            }
        }

        this.log(vscode.l10n.t('Clean completed'));
    }

    /**
     * 带重试机制的目录删除
     * 解决 Windows 上文件被占用导致的 EBUSY 错误
     * @param dirPath 目录路径
     * @param maxRetries 最大重试次数
     * @param delayMs 每次重试的延迟（毫秒）
     */
    private async removeDirectoryWithRetry(dirPath: string, maxRetries: number, delayMs: number): Promise<void> {
        // 先等待一小段时间，让文件系统释放句柄
        await new Promise(resolve => setTimeout(resolve, 100));
        
        let lastError: Error | null = null;
        
        for (let attempt = 1; attempt <= maxRetries; attempt++) {
            try {
                // 尝试使用 maxRetries 选项，让 Node.js 自己重试
                await fs.promises.rm(dirPath, { 
                    recursive: true, 
                    force: true,
                    maxRetries: 3,
                    retryDelay: 100
                });
                
                // 成功，记录日志并返回
                if (attempt > 1) {
                    this.log(vscode.l10n.t('Directory removed (attempt {0})', attempt));
                }
                return;
                
            } catch (error) {
                lastError = error as Error;
                const errorCode = (error as any)?.code;
                
                // 如果不是文件占用错误，直接抛出
                if (errorCode !== 'EBUSY' && errorCode !== 'EPERM' && errorCode !== 'EACCES' && errorCode !== 'ENOTEMPTY') {
                    throw error;
                }
                
                // 如果是最后一次尝试，尝试备用方案
                if (attempt === maxRetries) {
                    this.log(vscode.l10n.t('Directory removal failed after {0} retries, trying fallbacks...', maxRetries));
                    break;
                }
                
                // 等待后重试
                this.log(vscode.l10n.t('Directory removal failed (attempt {0}), retrying in {1}ms... error: {2}', attempt, delayMs, String(errorCode)));
                await new Promise(resolve => setTimeout(resolve, delayMs));
                
                // 指数退避：每次重试延迟翻倍
                delayMs *= 2;
            }
        }
        
        // 所有重试都失败，尝试逐个删除文件
        try {
            this.log(vscode.l10n.t('Trying to delete files one by one...'));
            await this.removeDirectoryRecursively(dirPath);
            this.log(vscode.l10n.t('File-by-file deletion succeeded'));
            return;
        } catch (recursiveError) {
            this.log(vscode.l10n.t('File-by-file deletion also failed: {0}', (recursiveError as Error).message));
        }
        
        // 最后尝试：使用 rimraf 风格的强制删除
        try {
            this.log(vscode.l10n.t('Trying forced removal (ignoring errors)...'));
            await this.forceRemoveDirectory(dirPath);
            this.log(vscode.l10n.t('Forced removal succeeded'));
            return;
        } catch (forceError) {
            this.log(vscode.l10n.t('Forced removal failed: {0}', (forceError as Error).message));
        }
        
        // 抛出详细的错误信息
        throw new Error(vscode.l10n.t(
            'Cannot delete directory {0}\n\nError: {1}\n\nPossible causes:\n1. Files are locked by another process (build process, file browser, antivirus)\n2. Insufficient file permissions\n3. Disk error\n\nSuggestions:\n1. Close programs that may hold the files (such as a file browser)\n2. Temporarily disable antivirus real-time protection\n3. Delete the build directory manually and retry\n4. Restart VS Code',
            dirPath,
            lastError?.message || vscode.l10n.t('Unknown error')
        ));
    }

    /**
     * 强制删除目录（忽略部分错误）
     * 尽可能删除文件，即使部分文件删除失败也继续
     */
    private async forceRemoveDirectory(dirPath: string): Promise<void> {
        if (!fs.existsSync(dirPath)) {
            return;
        }

        try {
            const entries = await fs.promises.readdir(dirPath, { withFileTypes: true });
            
            // 并行删除所有条目（提高速度）
            await Promise.allSettled(
                entries.map(async (entry) => {
                    const fullPath = path.join(dirPath, entry.name);
                    
                    if (entry.isDirectory()) {
                        // 递归删除子目录
                        await this.forceRemoveDirectory(fullPath);
                    } else {
                        // 删除文件
                        try {
                            await fs.promises.unlink(fullPath);
                        } catch (error) {
                            // 忽略单个文件删除失败
                            this.log(vscode.l10n.t('Skipping file: {0} ({1})', entry.name, (error as Error).message));
                        }
                    }
                })
            );
            
            // 尝试删除目录本身
            try {
                await fs.promises.rmdir(dirPath);
            } catch (error) {
                // 如果目录不为空，再次尝试
                const errorCode = (error as any)?.code;
                if (errorCode === 'ENOTEMPTY') {
                    // 等待一下再试
                    await new Promise(resolve => setTimeout(resolve, 500));
                    await fs.promises.rmdir(dirPath);
                } else {
                    throw error;
                }
            }
        } catch (error) {
            // 记录错误但不抛出
            this.log(vscode.l10n.t('Error while removing directory: {0}', (error as Error).message));
        }
    }

    /**
     * 递归删除目录（逐个删除文件）
     * 作为备用方案，当批量删除失败时使用
     */
    private async removeDirectoryRecursively(dirPath: string): Promise<void> {
        if (!fs.existsSync(dirPath)) {
            return;
        }

        const entries = await fs.promises.readdir(dirPath, { withFileTypes: true });
        
        for (const entry of entries) {
            const fullPath = path.join(dirPath, entry.name);
            
            if (entry.isDirectory()) {
                // 递归删除子目录
                await this.removeDirectoryRecursively(fullPath);
            } else {
                // 删除文件，带重试
                for (let i = 0; i < 3; i++) {
                    try {
                        await fs.promises.unlink(fullPath);
                        break;
                    } catch (error) {
                        if (i === 2) throw error;
                        await new Promise(resolve => setTimeout(resolve, 200));
                    }
                }
            }
        }
        
        // 删除空目录，带重试
        for (let i = 0; i < 3; i++) {
            try {
                await fs.promises.rmdir(dirPath);
                break;
            } catch (error) {
                if (i === 2) throw error;
                await new Promise(resolve => setTimeout(resolve, 200));
            }
        }
    }

    /**
     * 清理资源
     */
    dispose(): void {
        this.stop();
        if (this.taskEndListener) {
            this.taskEndListener.dispose();
            this.taskEndListener = null;
        }
        if (this.debugSessionListener) {
            this.debugSessionListener.dispose();
            this.debugSessionListener = null;
        }
        this.buildManager?.dispose();
    }
}
