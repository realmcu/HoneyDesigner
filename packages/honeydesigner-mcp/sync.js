#!/usr/bin/env node
/**
 * 发布前把仓库 scripts/ 下的 MCP 脚本和 LICENSE 拷进本包。
 *
 * npm 包与 VSIX 里的脚本必须是同一份代码，所以这里不入库副本，
 * 而是在 `npm pack` / `npm publish` 前由 prepack 钩子同步一次。
 * 版本号也同步成仓库根 package.json 的版本，插件与 npm 包同号发布。
 */
'use strict';

const fs = require('fs');
const path = require('path');

const packageDir = __dirname;
const repoRoot = path.resolve(packageDir, '..', '..');

const FILES = [
    ['scripts/honeydesigner-mcp.js', 'scripts/honeydesigner-mcp.js'],
    ['scripts/honeydesigner-bridge.js', 'scripts/honeydesigner-bridge.js'],
    ['LICENSE', 'LICENSE'],
];

for (const [from, to] of FILES) {
    const source = path.join(repoRoot, from);
    const target = path.join(packageDir, to);
    if (!fs.existsSync(source)) {
        console.error(`sync: missing ${from}`);
        process.exit(1);
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(source, target);
    console.log(`sync: ${from} -> packages/honeydesigner-mcp/${to}`);
}

// 与插件同号：插件 2.2.20 对应 npm 包 2.2.20，排查问题时一眼能对上
const rootVersion = require(path.join(repoRoot, 'package.json')).version;
const manifestPath = path.join(packageDir, 'package.json');
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
if (manifest.version !== rootVersion) {
    manifest.version = rootVersion;
    fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    console.log(`sync: version -> ${rootVersion}`);
}
