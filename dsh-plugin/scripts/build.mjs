#!/usr/bin/env node
/**
 * 把浏览器设计器（dist/web）装进 DSH 插件目录，供打包分发使用。
 *
 *   npm run build:dsh-plugin                       # 先构建再复制
 *   npm run build:dsh-plugin -- --skip-web         # 复用已有 dist/web
 *   npm run build:dsh-plugin -- --with-toolchain   # 连浏览器内编译工具链一起带上（默认不带）
 *
 * 复制时跳过两类东西：
 *   1. sourcemap —— 插件里用不到，占 10MB 左右；
 *   2. 浏览器内「完整编译」用的工具链（sim/clang 100MB、sim/binaryen 14MB 与头文件包）。
 *      它存在的理由是「纯静态网页版没有后端」，只能把编译器塞进浏览器；DSH 插件有宿主
 *      进程，honeygui_build 直接调本机 scons/gcc，所以默认不带，省 115MB 下载。
 *      要让面板里的「浏览器内编译」可用（例如只想用网页版），加 --with-toolchain。
 *      sim/engine 与 sim/videos 始终保留（快速预览仿真、视频预览）。
 *
 * 产物在 dsh-plugin/web/，插件的 resolveDist 会优先用它（本地开发时没有这个目录，
 * 就退回仓库的 dist/web）。
 */
import { execFileSync } from 'node:child_process';
import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');
const DIST = path.join(REPO, 'dist', 'web');
const TARGET = path.join(REPO, 'dsh-plugin', 'web');

const skipWeb = process.argv.includes('--skip-web');
const skipEngine = process.argv.includes('--skip-engine');
/** 默认不带浏览器内编译工具链（DSH 里用本机 scons/gcc 编译）；--with-toolchain 才打包 */
const withToolchain = process.argv.includes('--with-toolchain');

/** 浏览器内「完整编译」的工具链：默认不带进包 */
const TOOLCHAIN_PATHS = ['sim/clang', 'sim/binaryen', 'sim/toolchain.json', 'sim/toolchain.pack'];

function sizeOf(dir) {
    let total = 0;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        total += entry.isDirectory() ? sizeOf(full) : statSync(full).size;
    }
    return total;
}

/**
 * cpSync 的 filter 在 Windows 上拿到的是 `\\?\C:\...` 长路径，直接和 DIST 做
 * path.relative 匹配不上（两份路径不同形），所以先去掉长路径前缀再比。
 */
function relativeOf(root, source) {
    const strip = value => String(value).replace(/^[\\/]{2}\?[\\/]/, '');
    return path.relative(strip(root), strip(source)).split(path.sep).join('/');
}

/** 复制过滤：sourcemap 默认跳过；工具链只在 --with-toolchain 时带上 */
function keepSource(root) {
    return source => {
        if (source.endsWith('.map')) return false;
        if (withToolchain) return true;
        const relative = relativeOf(root, source);
        if (relative.startsWith('../')) return true;
        return !TOOLCHAIN_PATHS.some(entry => relative === entry || relative.startsWith(`${entry}/`));
    };
}

function runNpm(script) {
    const isWindows = process.platform === 'win32';
    execFileSync(
        isWindows ? 'cmd.exe' : 'npm',
        isWindows ? ['/c', `npm run ${script}`] : ['run', script],
        { cwd: REPO, stdio: 'inherit' },
    );
}

if (!skipWeb) {
    runNpm('build:web');
}

if (!existsSync(path.join(DIST, 'index.html'))) {
    console.error(`build:dsh-plugin: ${DIST} 没有 index.html，先执行 npm run build:web`);
    process.exit(1);
}

rmSync(TARGET, { recursive: true, force: true });
cpSync(DIST, TARGET, { recursive: true, filter: keepSource(DIST) });

const bytes = sizeOf(TARGET);
const note = withToolchain ? '已跳过 sourcemap（含浏览器内编译工具链）' : '已跳过 sourcemap 与浏览器内编译工具链';
console.log(`build:dsh-plugin: ${path.relative(REPO, TARGET)} (${(bytes / 1024 / 1024).toFixed(1)} MB，${note})`);

// 无头生成引擎：agent 工具用它校验/生成，不需要浏览器面板
if (!skipEngine) {
    runNpm('build:generate-tool');
}
const engineSource = path.join(REPO, 'dist', 'generate-tool', 'generate.mjs');
if (!existsSync(engineSource)) {
    console.error(`build:dsh-plugin: ${engineSource} 不存在，先执行 npm run build:generate-tool`);
    process.exit(1);
}
const engineTargetDir = path.join(REPO, 'dsh-plugin', 'engine');
mkdirSync(engineTargetDir, { recursive: true });
const engineTarget = path.join(engineTargetDir, 'generate.mjs');
copyFileSync(engineSource, engineTarget);
console.log(`build:dsh-plugin: engine/generate.mjs (${(statSync(engineTarget).size / 1024 / 1024).toFixed(1)} MB)`);

// 仿真工具链：编译要用的 win32_sim 脚手架、引擎头文件与预编译库（约 17MB）。
// 只在调 honeygui_build 时才用到，但必须随包分发——用户机器上没有这个仓库。
const libSimSource = path.join(REPO, 'lib', 'sim');
if (!existsSync(libSimSource)) {
    console.error(`build:dsh-plugin: ${libSimSource} 不存在，无法打包仿真工具链`);
    process.exit(1);
}
const libSimTarget = path.join(REPO, 'dsh-plugin', 'lib', 'sim');
rmSync(libSimTarget, { recursive: true, force: true });
cpSync(libSimSource, libSimTarget, { recursive: true });
console.log(`build:dsh-plugin: lib/sim (${(sizeOf(libSimTarget) / 1024 / 1024).toFixed(1)} MB，编译用，honeygui_build 读取)`);

