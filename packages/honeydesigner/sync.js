#!/usr/bin/env node
/**
 * 发布前把仓库构建好的无头生成器、MCP 转发层、Web 设计器、本机仿真工具链和 LICENSE 拷进本包。
 *
 * generate.mjs 由主仓 `npm run build:generate-tool` 打包到 dist/generate-tool/；
 * MCP 脚本来自仓库根 scripts/，与 VS Code 扩展内嵌的是同一份；
 * Web 设计器来自主仓 `npm run build:web` + `scripts/prepare-web-sim.js` 生成的 dist/web；
 * 完整仿真使用本机 GCC/SCons：本包只带 lib/sim 编译脚手架，不带浏览器 WASM 编译器；
 * npm 包里不入库副本，而是在 `npm pack` / `npm publish` 前由 prepack 钩子同步一次。
 * 版本号也同步成仓库根 package.json 的版本，插件与 npm 包同号发布。
 */
'use strict';

const fs = require('fs');
const path = require('path');

const packageDir = __dirname;
const repoRoot = path.resolve(packageDir, '..', '..');

const FILES = [
    ['dist/generate-tool/generate.mjs', 'generate.mjs'],
    ['dist/generate-tool/README.txt', 'README.txt'],
    ['scripts/honeydesigner-mcp.js', 'scripts/honeydesigner-mcp.js'],
    ['scripts/honeydesigner-bridge.js', 'scripts/honeydesigner-bridge.js'],
    ['scripts/honeydesigner-web.mjs', 'scripts/honeydesigner-web.mjs'],
    ['scripts/honeydesigner-web-server.mjs', 'scripts/honeydesigner-web-server.mjs'],
    ['scripts/honeydesigner-web-host.mjs', 'scripts/honeydesigner-web-host.mjs'],
    ['scripts/honeydesigner-variants.mjs', 'scripts/honeydesigner-variants.mjs'],
    ['scripts/honeydesigner-variants-panel.html', 'scripts/honeydesigner-variants-panel.html'],
    ['scripts/honeydesigner-sim-panel.html', 'scripts/honeydesigner-sim-panel.html'],
    ['LICENSE', 'LICENSE'],
];

for (const [from, to] of FILES) {
    const source = path.join(repoRoot, from);
    const target = path.join(packageDir, to);
    if (!fs.existsSync(source)) {
        const hint = from.startsWith('dist/') ? '（先在仓库根执行 npm run build:generate-tool）' : '';
        console.error(`sync: missing ${from}${hint}`);
        process.exit(1);
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(source, target);
    console.log(`sync: ${from} -> packages/honeydesigner/${to}`);
}

const webSource = path.join(repoRoot, 'dist', 'web');
const webTarget = path.join(packageDir, 'web');
if (!fs.existsSync(path.join(webSource, 'index.html'))) {
    console.error('sync: missing dist/web/index.html（先在仓库根执行 npm run build:web && node scripts/prepare-web-sim.js --preview-only）');
    process.exit(1);
}
fs.rmSync(webTarget, { recursive: true, force: true });
fs.mkdirSync(webTarget, { recursive: true });
fs.cpSync(webSource, webTarget, {
    recursive: true,
    filter: source => {
        if (source.endsWith('.map')) return false;
        const relative = path.relative(webSource, source).split(path.sep).join('/');
        if (relative === 'sim/clang' || relative.startsWith('sim/clang/')) return false;
        if (relative === 'sim/binaryen' || relative.startsWith('sim/binaryen/')) return false;
        if (relative === 'sim/prebuilt' || relative.startsWith('sim/prebuilt/')) return false;
        if (relative === 'sim/toolchain.pack' || relative === 'sim/toolchain.json') return false;
        return true;
    },
});
console.log('sync: dist/web -> packages/honeydesigner/web');

const libSimSource = path.join(repoRoot, 'lib', 'sim');
const libSimTarget = path.join(packageDir, 'lib', 'sim');
if (!fs.existsSync(path.join(libSimSource, 'win32_sim'))) {
    console.error('sync: missing lib/sim/win32_sim（仿真编译脚手架）');
    process.exit(1);
}
fs.rmSync(libSimTarget, { recursive: true, force: true });
fs.mkdirSync(libSimTarget, { recursive: true });
fs.cpSync(libSimSource, libSimTarget, { recursive: true });
console.log('sync: lib/sim -> packages/honeydesigner/lib/sim');

// 与插件同号：插件 2.2.22 对应 npm 包 2.2.22，排查问题时一眼能对上
const rootVersion = require(path.join(repoRoot, 'package.json')).version;
const manifestPath = path.join(packageDir, 'package.json');
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
if (manifest.version !== rootVersion) {
    manifest.version = rootVersion;
    fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    console.log(`sync: version -> ${rootVersion}`);
}
