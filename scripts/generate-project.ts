/**
 * 命令行生成工程代码与 romfs，不需要打开 VS Code（由 scripts/generate-project.js 用 esbuild 打包后运行）。
 *
 * 走的是桌面版「仿真」的同一条链路，只去掉编译与运行两步：
 *   HmlValidationService    → ui/ 下每个 HML 的结构、引擎、资源与布局问题（只报告，不拦）
 *   CodeGenerator.generate  → src/ 下的 C 代码（与「生成代码」命令同一份）
 *   BuildCore.convertAssets → build/assets、build/app_romfs.c、build/app_romfs_<基址>.bin
 *
 * 用法：
 *   node scripts/generate-project.js [工程目录] [--no-code] [--no-romfs] [--quiet]
 *
 * 工程目录缺省为当前目录，必须含 project.json。生成过程只依赖 Node：
 * 代码生成里的 vscode 只用到 l10n.t（见 generate-project.js 的替身），romfs 由
 * src/simulation/RomfsPack 直接生成，与插件里跑的是同一份实现。
 */
import * as fs from 'fs';
import * as path from 'path';
import { CodeGenerator } from '../src/services/CodeGenerator';
import { HmlValidationService } from '../src/services/HmlValidationService';
import { loadProjectI18nCatalog } from '../src/project-i18n/files';
import { BuildCore, Logger } from '../src/simulation/BuildCore';
import { ProjectUtils } from '../src/utils/ProjectUtils';
import { RomfsConfig } from '../src/common/RomfsConfig';

function fail(message: string): never {
    console.error(`generate-project: ${message}`);
    process.exit(1);
}

/** 第一个不带 -- 的参数就是工程目录（本脚本没有带值的选项） */
function projectArg(): string | undefined {
    return process.argv.slice(2).find(arg => !arg.startsWith('--'));
}

function hasFlag(name: string): boolean {
    return process.argv.includes(name);
}

/** BuildCore 的日志接口；--quiet 时只保留错误 */
class CliLogger implements Logger {
    constructor(private readonly quiet: boolean) {}

    log(message: string, isError?: boolean): void {
        if (this.quiet && !isError) {
            return;
        }
        console.log(`${isError ? '! ' : ''}${message}`);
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

function reportArtifacts(projectRoot: string): void {
    const buildDir = path.join(projectRoot, 'build');
    const assetsDir = path.join(buildDir, 'assets');
    if (fs.existsSync(assetsDir)) {
        const files = listFiles(assetsDir);
        const bytes = files.reduce((sum, f) => sum + fs.statSync(path.join(assetsDir, f)).size, 0);
        console.log(`  build/assets: ${files.length} 个文件, ${formatSize(bytes)}`);
        const versionFile = path.join(assetsDir, 'version.txt');
        if (fs.existsSync(versionFile)) {
            console.log(`  build/assets/version.txt: ${fs.readFileSync(versionFile, 'utf-8').trim()}`);
        }
    }

    // romfs 产物名带基地址后缀，直接扫 build/ 下符合条件的文件，不用重复推导规则
    for (const name of fs.readdirSync(buildDir).sort()) {
        if (name === RomfsConfig.getFileName() || RomfsConfig.isBinFileName(name)) {
            const stat = fs.statSync(path.join(buildDir, name));
            console.log(`  build/${name}: ${formatSize(stat.size)}`);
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

/**
 * 校验 ui/ 下每个 HML，把问题打出来。
 *
 * 与 `/api/validate-hml` 走同一个服务：结构、目标引擎、资源文件、文本字体、布局。
 * 只报告不拦截——这些是设计质量问题，拦住生成会让一个能编过的工程跑不了，
 * 与插件里「Generate Code 遇到 error 仍然写出代码」保持一致。
 */
function validateHml(projectRoot: string, quiet: boolean): { errors: number; warnings: number } {
    const uiDir = ProjectUtils.getUiDir(projectRoot);
    const files = listHml(uiDir);
    if (files.length === 0) {
        return { errors: 0, warnings: 0 };
    }

    const validator = new HmlValidationService();
    const catalog = loadProjectI18nCatalog(projectRoot);
    let errors = 0;
    let warnings = 0;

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
            console.log(`  ! ui/${relPath}: 读取或校验失败 ${error instanceof Error ? error.message : String(error)}`);
            errors++;
            continue;
        }

        errors += result.errors.length;
        warnings += result.warnings.length;
        if (result.errors.length === 0 && (quiet || result.warnings.length === 0)) {
            continue;
        }
        console.log(`  ui/${relPath}`);
        for (const error of result.errors) {
            const who = error.componentId ? `[${error.componentId}] ` : '';
            console.log(`    E ${who}${error.message}`);
        }
        if (!quiet) {
            for (const warning of result.warnings) {
                const who = warning.componentId ? `[${warning.componentId}] ` : '';
                console.log(`    W ${who}${warning.message}`);
            }
        }
    }

    return { errors, warnings };
}

async function main(): Promise<void> {
    if (hasFlag('--help') || hasFlag('-h')) {
        const self = path.basename(process.argv[1] || 'generate-project.js');
        console.log(`用法: node ${self} [工程目录] [选项]

  工程目录      含 project.json、ui/、assets/ 的那一层，缺省为当前目录
  --no-code     只转换资源并打包 romfs，不生成 C 代码
  --no-romfs    只生成 C 代码，不转换资源、不打包 romfs
  --quiet       只输出错误`);
        return;
    }

    const quiet = hasFlag('--quiet');
    const projectRoot = path.resolve(projectArg() || process.cwd());

    if (!fs.existsSync(path.join(projectRoot, 'project.json'))) {
        fail(`${projectRoot} 下没有 project.json；请传入工程根目录（含 ui/、assets/ 的那一层）`);
    }

    const config = ProjectUtils.loadProjectConfig(projectRoot);
    const targetEngine = config.targetEngine || 'honeygui';
    console.log(`generate-project: 工程 ${config.name || path.basename(projectRoot)}（${targetEngine}），${projectRoot}`);
    if (targetEngine === 'honeygui') {
        const baseAddr = config.romfsBaseAddr || '(默认)';
        console.log(`  romfs 基地址: ${baseAddr}`);
    }

    // 仅在 honeygui 引擎下走 BuildCore 的资源转换与 romfs 打包；
    // LVGL 的资源转换在仿真流程里由 LvglResourceManager 完成，这里只生成代码。
    const doAssets = targetEngine === 'honeygui' && !hasFlag('--no-romfs');
    const doCode = !hasFlag('--no-code');

    // 每次只做一步，进度按实际执行的步骤编号
    const steps = 1 + (doCode ? 1 : 0) + (doAssets ? 1 : 0);
    let step = 0;

    // 校验始终执行：不生成代码时（--no-code）也想先知道 HML 有没有问题
    console.log(`[${++step}/${steps}] 校验 HML...`);
    const validation = validateHml(projectRoot, quiet);
    if (validation.errors > 0) {
        console.log(`  合计: ${validation.errors} 个错误, ${validation.warnings} 个警告（不拦截生成）`);
    } else if (!quiet) {
        console.log(validation.warnings > 0
            ? `  合计: 0 个错误, ${validation.warnings} 个警告`
            : '  无问题');
    }

    if (doCode) {
        const started = Date.now();
        console.log(`[${++step}/${steps}] 生成代码...`);
        const result = await new CodeGenerator().generate(projectRoot);
        if (!result.success) {
            fail(`代码生成失败: ${result.errors?.[0]?.error || '未知错误'}`);
        }
        console.log(`  src/: ${result.totalFiles} 个文件, ${Date.now() - started} ms`);
        if (result.validationIssues.length > 0) {
            console.log(`  校验问题: ${result.validationIssues.length} 个`);
            for (const issue of result.validationIssues.slice(0, 10)) {
                console.log(`    - ${issue.file}: ${issue.message}`);
            }
            if (result.validationIssues.length > 10) {
                console.log(`    ... 其余 ${result.validationIssues.length - 10} 个见「生成代码」面板`);
            }
        }
    }

    if (doAssets) {
        const started = Date.now();
        console.log(`[${++step}/${steps}] 转换资源并打包 romfs...`);
        // setupBuildDir 只是给编译用的脚手架（win32_sim / main.c / SConscript），
        // convertAssets 自己会建 build/ 与 build/assets，不编译就不必复制这些。
        const core = new BuildCore(projectRoot, path.resolve(__dirname, '..', '..', '..', 'lib', 'sim'), config, new CliLogger(quiet));
        await core.convertAssets();
        console.log(`  完成, ${Date.now() - started} ms`);
        reportArtifacts(projectRoot);
    }

    if (targetEngine === 'lvgl') {
        console.log('generate-project: LVGL 工程的资源转换与 romfs 打包在仿真流程内完成，这里只生成代码');
    }
}

main().catch(error => fail(error instanceof Error ? (error.stack || error.message) : String(error)));
