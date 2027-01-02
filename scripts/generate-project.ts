/**
 * 命令行生成工程代码与 romfs，不需要打开 VS Code（由 scripts/generate-project.js 用 esbuild 打包后运行）。
 *
 * 走的是桌面版「仿真」的同一条链路，只去掉编译与运行两步：
 *   HmlValidationService    → ui/ 下每个 HML 的结构、引擎、资源与布局问题（只报告，不拦）
 *   CodeGenerator.generate  → src/ 下的 C 代码（与「生成代码」命令同一份）
 *   BuildCore.convertAssets → build/assets、build/app_romfs.c、build/app_romfs_<基址>.bin
 *
 * 用法：
 *   node scripts/generate-project.js [工程目录] [--no-code] [--no-romfs] [--quiet] [--json]
 *
 * 工程目录缺省为当前目录，必须含 project.json。生成过程只依赖 Node：
 * 代码生成里的 vscode 只用到 l10n.t（见 generate-project.js 的替身），romfs 由
 * src/simulation/RomfsPack 直接生成，与插件里跑的是同一份实现。
 *
 * `--json` 给宿主工具用：stdout 只输出一个 JSON 报告，人读的进度全部改到 stderr。
 */
import * as fs from 'fs';
import * as path from 'path';
import { CodeGenerator } from '../src/services/CodeGenerator';
import { HmlValidationService } from '../src/services/HmlValidationService';
import { loadProjectI18nCatalog } from '../src/project-i18n/files';
import { BuildCore, Logger } from '../src/simulation/BuildCore';
import { parseCompilerDiagnostics, summarizeDiagnostics } from '../src/services/CompilerDiagnostics';
import { ProjectUtils } from '../src/utils/ProjectUtils';
import { RomfsConfig } from '../src/common/RomfsConfig';

/** --json 模式：stdout 是协议通道，人类可读的输出一律走 stderr */
let jsonMode = false;
/** --json 模式下真正的 stdout；其余写操作都被改道到 stderr */
let realStdoutWrite: typeof process.stdout.write | undefined;

/**
 * 进入 JSON 模式：把所有 stdout 输出改道到 stderr。
 *
 * 生成链路里的 Host 模块（HmlController、CodeGenerator、Logger 的 CLI 回退）会直接
 * console.log，逐个改成 logger 不现实；在进程边界上改道，协议通道才是干净的。
 */
function enterJsonMode(): void {
    jsonMode = true;
    realStdoutWrite = process.stdout.write.bind(process.stdout);
    const mirror = ((chunk: string | Uint8Array, encodingOrCallback?: unknown, callback?: unknown) =>
        (process.stderr.write as unknown as (chunk: unknown, encoding?: unknown, cb?: unknown) => boolean)(
            chunk, encodingOrCallback, callback,
        )) as typeof process.stdout.write;
    process.stdout.write = mirror;
}

/** 把报告写到真正的 stdout（JSON 模式下 stdout 已被改道） */
function writeReport(report: unknown): void {
    const write = realStdoutWrite ?? process.stdout.write.bind(process.stdout);
    write.call(process.stdout, `${JSON.stringify(report)}\n`);
}

function emit(message: string): void {
    console.log(message);
}

function fail(message: string): never {
    if (jsonMode) {
        writeReport({ ok: false, error: message });
    } else {
        console.error(`generate-project: ${message}`);
    }
    process.exit(1);
}

/** 第一个不带 -- 的参数就是工程目录（本脚本没有带值的选项） */
function projectArg(): string | undefined {
    return process.argv.slice(2).find(arg => !arg.startsWith('--'));
}

function hasFlag(name: string): boolean {
    return process.argv.includes(name);
}

/** `--name value` 形式的取值参数 */
function flagValue(name: string): string | undefined {
    const index = process.argv.indexOf(name);
    if (index === -1) {
        return undefined;
    }
    const value = process.argv[index + 1];
    return value !== undefined && !value.startsWith('--') ? value : undefined;
}

/**
 * 仿真工具链（lib/sim）位置：`--lib-sim` 优先，其次 `HONEYGUI_LIB_SIM`，
 * 最后从产物所在目录逐级向上找（out/ 与 dist/generate-tool/ 的层级不同）。
 */
function resolveLibSimPath(): string {
    const explicit = flagValue('--lib-sim') ?? process.env.HONEYGUI_LIB_SIM;
    if (explicit) {
        return path.resolve(explicit);
    }
    for (let dir = __dirname; ; dir = path.dirname(dir)) {
        const candidate = path.join(dir, 'lib', 'sim');
        if (fs.existsSync(path.join(candidate, 'win32_sim'))) {
            return candidate;
        }
        if (path.dirname(dir) === dir) {
            return path.resolve(__dirname, '..', 'lib', 'sim');
        }
    }
}

/** BuildCore 的日志接口；--quiet 时只保留错误 */
class CliLogger implements Logger {
    constructor(private readonly quiet: boolean) {}

    log(message: string, isError?: boolean): void {
        if (this.quiet && !isError) {
            return;
        }
        emit(`${isError ? '! ' : ''}${message}`);
    }
}

function formatSize(bytes: number): string {
    return bytes >= 1024 * 1024
        ? `${(bytes / 1024 / 1024).toFixed(1)} MB`
        : `${Math.ceil(bytes / 1024)} KB`;
}

/** 目录下全部文件的相对路径，用 `/` 分隔 */
function listFiles(dir: string, rel = ''): string[] {
    return fs.readdirSync(path.join(dir, rel), { withFileTypes: true }).flatMap(entry => {
        const relPath = rel ? `${rel}/${entry.name}` : entry.name;
        return entry.isDirectory() ? listFiles(dir, relPath) : [relPath];
    });
}

function collectArtifacts(projectRoot: string): Array<{ path: string; bytes: number }> {
    const buildDir = path.join(projectRoot, 'build');
    const out: Array<{ path: string; bytes: number }> = [];
    if (!fs.existsSync(buildDir)) {
        return out;
    }
    const assetsDir = path.join(buildDir, 'assets');
    if (fs.existsSync(assetsDir)) {
        for (const file of listFiles(assetsDir)) {
            out.push({ path: `build/assets/${file}`, bytes: fs.statSync(path.join(assetsDir, file)).size });
        }
    }
    for (const name of fs.readdirSync(buildDir).sort()) {
        if (name === RomfsConfig.getFileName() || RomfsConfig.isBinFileName(name)) {
            out.push({ path: `build/${name}`, bytes: fs.statSync(path.join(buildDir, name)).size });
        }
    }
    return out;
}

function reportArtifacts(projectRoot: string): void {
    const buildDir = path.join(projectRoot, 'build');
    const assetsDir = path.join(buildDir, 'assets');
    if (fs.existsSync(assetsDir)) {
        const files = listFiles(assetsDir);
        const bytes = files.reduce((sum, f) => sum + fs.statSync(path.join(assetsDir, f)).size, 0);
        emit(`  build/assets: ${files.length} 个文件, ${formatSize(bytes)}`);
        const versionFile = path.join(assetsDir, 'version.txt');
        if (fs.existsSync(versionFile)) {
            emit(`  build/assets/version.txt: ${fs.readFileSync(versionFile, 'utf-8').trim()}`);
        }
    }

    // romfs 产物名带基地址后缀，直接扫 build/ 下符合条件的文件，不用重复推导规则
    for (const name of fs.readdirSync(buildDir).sort()) {
        if (name === RomfsConfig.getFileName() || RomfsConfig.isBinFileName(name)) {
            const stat = fs.statSync(path.join(buildDir, name));
            emit(`  build/${name}: ${formatSize(stat.size)}`);
        }
    }
}

/** ui/ 下全部 .hml 的相对路径 */
function listHml(uiDir: string, rel = ''): string[] {
    const dir = path.join(uiDir, rel);
    if (!fs.existsSync(dir)) {
        return [];
    }
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
        const relPath = rel ? `${rel}/${entry.name}` : entry.name;
        return entry.isDirectory()
            ? listHml(uiDir, relPath)
            : (entry.name.toLowerCase().endsWith('.hml') ? [relPath] : []);
    });
}

interface ValidationFinding {
    severity: 'error' | 'warning';
    message: string;
    componentId?: string;
    attribute?: string;
    type?: string;
}

interface FileValidation {
    file: string;
    errors: ValidationFinding[];
    warnings: ValidationFinding[];
}

/**
 * 校验 ui/ 下每个 HML，把问题打出来。
 *
 * 与 `/api/validate-hml` 走同一个服务：结构、目标引擎、资源文件、文本字体、布局。
 * 只报告不拦截——这些是设计质量问题，拦住生成会让一个能编过的工程跑不了，
 * 与插件里「Generate Code 遇到 error 仍然写出代码」保持一致。
 */
function validateHml(projectRoot: string, quiet: boolean): { errors: number; warnings: number; files: FileValidation[] } {
    const uiDir = ProjectUtils.getUiDir(projectRoot);
    const files = listHml(uiDir);
    if (files.length === 0) {
        return { errors: 0, warnings: 0, files: [] };
    }

    const validator = new HmlValidationService();
    const catalog = loadProjectI18nCatalog(projectRoot);
    let errors = 0;
    let warnings = 0;
    const collected: FileValidation[] = [];

    for (const relPath of files) {
        const filePath = path.join(uiDir, ...relPath.split('/'));
        let result;
        try {
            result = validator.validateHml(fs.readFileSync(filePath, 'utf-8'), {
                projectRoot,
                filePath,
                i18nCatalog: catalog,
                previewLocale: catalog.activeLocale || catalog.defaultLocale,
            });
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            emit(`  ! ui/${relPath}: 读取或校验失败 ${message}`);
            errors++;
            collected.push({
                file: `ui/${relPath}`,
                errors: [{ severity: 'error', message: `读取或校验失败 ${message}` }],
                warnings: [],
            });
            continue;
        }

        errors += result.errors.length;
        warnings += result.warnings.length;
        collected.push({
            file: `ui/${relPath}`,
            errors: result.errors.map(error => ({
                severity: 'error' as const,
                message: error.message,
                componentId: error.componentId,
                attribute: error.attribute,
                type: error.type,
            })),
            warnings: result.warnings.map(warning => ({
                severity: 'warning' as const,
                message: warning.message,
                componentId: warning.componentId,
                attribute: warning.attribute,
                type: warning.type,
            })),
        });

        if (result.errors.length === 0 && (quiet || result.warnings.length === 0)) {
            continue;
        }
        emit(`  ui/${relPath}`);
        for (const error of result.errors) {
            const who = error.componentId ? `[${error.componentId}] ` : '';
            emit(`    E ${who}${error.message}`);
        }
        if (!quiet) {
            for (const warning of result.warnings) {
                const who = warning.componentId ? `[${warning.componentId}] ` : '';
                emit(`    W ${who}${warning.message}`);
            }
        }
    }

    return { errors, warnings, files: collected };
}

interface Report {
    ok: boolean;
    error?: string;
    projectRoot: string;
    name?: string;
    engine?: string;
    validation?: { errors: number; warnings: number; files: FileValidation[] };
    codegen?: {
        success: boolean;
        files: number;
        durationMs: number;
        issues: Array<{ file: string; message: string }>;
    } | null;
    assets?: { durationMs: number; artifacts: Array<{ path: string; bytes: number }> } | null;
}

async function main(): Promise<void> {
    if (hasFlag('--json')) {
        enterJsonMode();
    }

    if (hasFlag('--help') || hasFlag('-h')) {
        const self = path.basename(process.argv[1] || 'generate-project.js');
        console.log(`用法: node ${self} [工程目录] [选项]
       node ${self} mcp
       node ${self} web [--workspace <工程目录>] [--port 39300] [--open]

  mcp           启动 MCP 转发层（给外部 AI 工具读取设计器选区）
  web           启动本地 Web 版设计器（完整仿真使用本机 scons/gcc）
  工程目录      含 project.json、ui/、assets/ 的那一层，缺省为当前目录
  --no-code     只转换资源并打包 romfs，不生成 C 代码
  --no-romfs    只生成 C 代码，不转换资源、不打包 romfs
  --quiet       只输出错误
  --json        stdout 只输出一份 JSON 报告（进度改为 stderr）`);
        return;
    }

    const quiet = hasFlag('--quiet') || jsonMode;
    const projectRoot = path.resolve(projectArg() || process.cwd());

    if (!fs.existsSync(path.join(projectRoot, 'project.json'))) {
        fail(`${projectRoot} 下没有 project.json；请传入工程根目录（含 ui/、assets/ 的那一层）`);
    }

    const config = ProjectUtils.loadProjectConfig(projectRoot);
    const targetEngine = config.targetEngine || 'honeygui';
    const started = Date.now();
    const report: Report = {
        ok: true,
        projectRoot,
        name: config.name || path.basename(projectRoot),
        engine: targetEngine,
    };

    emit(`generate-project: 工程 ${report.name}（${targetEngine}），${projectRoot}`);
    if (targetEngine === 'honeygui') {
        emit(`  romfs 基地址: ${config.romfsBaseAddr || '(默认)'}`);
    }

    // 仅在 honeygui 引擎下走 BuildCore 的资源转换与 romfs 打包；
    // LVGL 的资源转换在仿真流程里由 LvglResourceManager 完成，这里只生成代码。
    const doAssets = targetEngine === 'honeygui' && !hasFlag('--no-romfs');
    const doCode = !hasFlag('--no-code');
    /** 编译：走与 VS Code 仿真相同的 BuildCore + SCons 链路 */
    const doBuild = hasFlag('--build');

    if (doBuild) {
        if (targetEngine !== 'honeygui') {
            fail('--build 目前只支持 honeygui 引擎（LVGL 走 lvgl-pc 的 CMake 工程）');
        }
        if (!doAssets) {
            fail('--build 需要先转换资源：去掉 --no-romfs 再试');
        }
        const libSim = resolveLibSimPath();
        if (!fs.existsSync(path.join(libSim, 'win32_sim'))) {
            fail(`找不到仿真脚手架 ${path.join(libSim, 'win32_sim')}；用 --lib-sim 指定 lib/sim 目录`);
        }
    }

    // 每次只做一步，进度按实际执行的步骤编号
    const steps = 1 + (doCode ? 1 : 0) + (doAssets ? 1 : 0) + (doBuild ? 1 : 0);
    let step = 0;

    // 校验始终执行：不生成代码时（--no-code）也想先知道 HML 有没有问题
    emit(`[${++step}/${steps}] 校验 HML...`);
    const validation = validateHml(projectRoot, quiet);
    report.validation = validation;
    if (validation.errors > 0) {
        emit(`  合计: ${validation.errors} 个错误, ${validation.warnings} 个警告（不拦截生成）`);
    } else if (!quiet) {
        emit(validation.warnings > 0
            ? `  合计: 0 个错误, ${validation.warnings} 个警告`
            : '  无问题');
    }

    if (doCode) {
        const codeStarted = Date.now();
        emit(`[${++step}/${steps}] 生成代码...`);
        const result = await new CodeGenerator().generate(projectRoot);
        if (!result.success) {
            const message = `代码生成失败: ${result.errors?.[0]?.error || '未知错误'}`;
            if (jsonMode) {
                report.ok = false;
                report.error = message;
                report.codegen = {
                    success: false,
                    files: result.totalFiles,
                    durationMs: Date.now() - codeStarted,
                    issues: [],
                };
                writeReport(report);
                process.exit(1);
            }
            fail(message);
        }
        const issues = result.validationIssues ?? [];
        report.codegen = {
            success: true,
            files: result.totalFiles,
            durationMs: Date.now() - codeStarted,
            issues: issues.map(issue => ({ file: issue.file, message: issue.message })),
        };
        emit(`  src/: ${result.totalFiles} 个文件, ${Date.now() - codeStarted} ms`);
        if (issues.length > 0) {
            emit(`  校验问题: ${issues.length} 个`);
            for (const issue of issues.slice(0, 10)) {
                emit(`    - ${issue.file}: ${issue.message}`);
            }
            if (issues.length > 10) {
                emit(`    ... 其余 ${issues.length - 10} 个见「生成代码」面板`);
            }
        }
    }

    if (doAssets) {
        const assetsStarted = Date.now();
        emit(`[${++step}/${steps}] 转换资源并打包 romfs...`);
        // setupBuildDir 只是给编译用的脚手架（win32_sim / main.c / SConscript），
        // convertAssets 自己会建 build/ 与 build/assets，不编译就不必复制这些。
        const core = new BuildCore(projectRoot, resolveLibSimPath(), config, new CliLogger(quiet));
        if (doBuild) {
            // 必须先于资源转换：build/ 不完整时 setupBuildDir 会清空整个目录
            await core.setupBuildDir();
        }
        await core.convertAssets();
        report.assets = { durationMs: Date.now() - assetsStarted, artifacts: collectArtifacts(projectRoot) };
        emit(`  完成, ${Date.now() - assetsStarted} ms`);
        reportArtifacts(projectRoot);
    }

    if (doBuild) {
        const buildStarted = Date.now();
        emit(`[${++step}/${steps}] 编译（scons）...`);
        const core = new BuildCore(projectRoot, resolveLibSimPath(), config, new CliLogger(quiet));
        let compileError: unknown;
        try {
            await core.copyGeneratedCode();
            await core.compile();
        } catch (error) {
            compileError = error;
        }
        const log = [...core.getCompileLog()];
        const diagnostics = parseCompilerDiagnostics(log, projectRoot);
        const summary = summarizeDiagnostics(diagnostics);
        const buildDir = path.join(projectRoot, 'build');
        const executable = fs.existsSync(buildDir)
            ? fs.readdirSync(buildDir).find(name => /\.(exe|elf)$/i.test(name) || name === 'gui')
            : undefined;
        report.build = {
            ok: compileError === undefined && summary.errors === 0,
            durationMs: Date.now() - buildStarted,
            errors: summary.errors,
            warnings: summary.warnings,
            diagnostics: diagnostics.slice(0, 60).map(item => ({
                file: item.file,
                line: item.line,
                severity: item.severity,
                message: item.message,
            })),
            outputTail: log.slice(-30),
            executable: executable ? `build/${executable}` : undefined,
            error: compileError === undefined ? undefined : (compileError instanceof Error ? compileError.message : String(compileError)),
        };
        emit(`  ${summary.errors} 个错误, ${summary.warnings} 个警告, ${Date.now() - buildStarted} ms`);
        if (executable) {
            emit(`  产物: build/${executable}`);
        }
        for (const item of diagnostics.slice(0, 10)) {
            emit(`    ${item.severity === 'error' ? 'E' : 'W'} ${item.file ?? ''}:${item.line ?? 0} ${item.message}`);
        }
        if (!report.build.ok) {
            report.ok = false;
        }
    }

    if (targetEngine === 'lvgl') {
        emit('generate-project: LVGL 工程的资源转换与 romfs 打包在仿真流程内完成，这里只生成代码');
    }

    emit(`generate-project: 完成，共 ${Date.now() - started} ms`);
    if (jsonMode) {
        writeReport(report);
    }
    if (!report.ok) {
        process.exitCode = 1;
    }
}

main().catch(error => fail(error instanceof Error ? (error.stack || error.message) : String(error)));
