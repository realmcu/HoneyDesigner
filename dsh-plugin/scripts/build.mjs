#!/usr/bin/env node
/**
 * 把浏览器设计器（dist/web）装进 DSH 插件目录，供打包分发使用。
 *
 *   npm run build:dsh-plugin            # 先构建再复制
 *   npm run build:dsh-plugin -- --skip-web   # 复用已有 dist/web
 *
 * 复制时跳过 sourcemap：插件里用不到，占 10MB 左右。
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
cpSync(DIST, TARGET, {
    recursive: true,
    filter: source => !source.endsWith('.map'),
});

function sizeOf(dir) {
    let total = 0;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        total += entry.isDirectory() ? sizeOf(full) : statSync(full).size;
    }
    return total;
}

const bytes = sizeOf(TARGET);
console.log(`build:dsh-plugin: ${path.relative(REPO, TARGET)} (${(bytes / 1024 / 1024).toFixed(1)} MB，已跳过 sourcemap)`);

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
