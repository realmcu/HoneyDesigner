#!/usr/bin/env node
/**
 * `honeydesigner web`：启动本地 Web 版设计器。
 *
 * 零依赖静态服务：只监听 127.0.0.1，托管 npm 包里的 web/ 目录
 * （由主仓 `npm run build:web` 构建、`scripts/prepare-web-sim.js` 准备仿真资源）。
 * 浏览器里通过 IndexedDB / File System Access API 管理工程，不依赖 VS Code 或 DSH 插件。
 */
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const HOST = '127.0.0.1';
const DEFAULT_PORT = 39300;
const WEB_ROOT = path.resolve(__dirname, '..', 'web');

const MIME_TYPES = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.map': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.ico': 'image/x-icon',
    '.wasm': 'application/wasm',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
    '.ttf': 'font/ttf',
    '.otf': 'font/otf',
    '.mp4': 'video/mp4',
    '.webm': 'video/webm',
    '.zip': 'application/zip',
    '.bin': 'application/octet-stream',
    '.pack': 'application/octet-stream',
};

function printHelp() {
    console.log(`用法: honeydesigner web [选项]

启动本地 Web 版 HoneyDesigner（默认 http://127.0.0.1:39300/）。

  --port <端口>  监听端口，默认 ${DEFAULT_PORT}；端口被占用时自动顺延
  --open         启动后用系统默认浏览器打开
  -h, --help     显示帮助`);
}

function parseArgs(argv) {
    const args = argv[0] === 'web' ? argv.slice(1) : argv;
    const options = { port: DEFAULT_PORT, open: false };
    for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if (arg === '--help' || arg === '-h') {
            printHelp();
            process.exit(0);
        }
        if (arg === '--open') {
            options.open = true;
            continue;
        }
        if (arg === '--port' || arg === '-p') {
            const value = Number(args[++i]);
            if (!Number.isInteger(value) || value < 0 || value > 65535) {
                console.error(`honeydesigner web: 无效端口：${args[i]}`);
                process.exit(1);
            }
            options.port = value;
            continue;
        }
        if (arg.startsWith('--port=')) {
            const value = Number(arg.slice('--port='.length));
            if (!Number.isInteger(value) || value < 0 || value > 65535) {
                console.error(`honeydesigner web: 无效端口：${arg.slice('--port='.length)}`);
                process.exit(1);
            }
            options.port = value;
            continue;
        }
        console.error(`honeydesigner web: 不认识的参数：${arg}`);
        process.exit(1);
    }
    return options;
}

function resolveFile(pathname) {
    let decoded;
    try {
        decoded = decodeURIComponent(pathname);
    } catch {
        return undefined;
    }
    const relativePath = decoded.replace(/^\/+/, '') || 'index.html';
    const filePath = path.resolve(WEB_ROOT, relativePath);
    const relative = path.relative(WEB_ROOT, filePath);
    if (relative.startsWith('..') || path.isAbsolute(relative)) {
        return undefined;
    }
    let stat;
    try {
        stat = fs.statSync(filePath);
    } catch {
        return undefined;
    }
    if (stat.isDirectory()) {
        const indexFile = path.join(filePath, 'index.html');
        try {
            stat = fs.statSync(indexFile);
            return { filePath: indexFile, stat };
        } catch {
            return undefined;
        }
    }
    return { filePath, stat };
}

function parseRange(header, size) {
    if (!header || !header.startsWith('bytes=')) {
        return undefined;
    }
    const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
    if (!match) {
        return undefined;
    }
    let start = match[1] === '' ? undefined : Number(match[1]);
    let end = match[2] === '' ? undefined : Number(match[2]);
    if (start === undefined && end === undefined) {
        return undefined;
    }
    if (start === undefined) {
        start = Math.max(0, size - end);
        end = size - 1;
    } else {
        end = end === undefined ? size - 1 : Math.min(end, size - 1);
    }
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start > end || start >= size) {
        return { invalid: true };
    }
    return { start, end };
}

function sendFile(req, res, filePath, stat) {
    const contentType = MIME_TYPES[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
    const range = parseRange(req.headers.range, stat.size);
    if (range && range.invalid) {
        res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
        res.end();
        return;
    }
    const start = range ? range.start : 0;
    const end = range ? range.end : stat.size - 1;
    res.setHeader('Content-Type', contentType);
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Length', end - start + 1);
    if (range) {
        res.setHeader('Content-Range', `bytes ${start}-${end}/${stat.size}`);
    }
    res.writeHead(range ? 206 : 200);
    if (req.method === 'HEAD' || stat.size === 0) {
        res.end();
        return;
    }
    const stream = fs.createReadStream(filePath, { start, end });
    stream.on('error', () => res.destroy());
    stream.pipe(res);
}

function handleRequest(req, res) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, { Allow: 'GET, HEAD' });
        res.end('Method Not Allowed');
        return;
    }
    let pathname;
    try {
        pathname = new URL(req.url || '/', `http://${HOST}`).pathname;
    } catch {
        res.writeHead(400);
        res.end('Bad Request');
        return;
    }
    const file = resolveFile(pathname);
    if (!file) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(`Not Found: ${pathname}`);
        return;
    }
    sendFile(req, res, file.filePath, file.stat);
}

function listen(server, port) {
    return new Promise((resolve, reject) => {
        const onError = error => {
            server.off('listening', onListening);
            reject(error);
        };
        const onListening = () => {
            server.off('error', onError);
            resolve(server.address().port);
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(port, HOST);
    });
}

async function listenNear(server, firstPort) {
    const maxAttempts = firstPort === 0 ? 1 : 20;
    for (let offset = 0; offset < maxAttempts; offset++) {
        const port = firstPort === 0 ? 0 : firstPort + offset;
        try {
            return await listen(server, port);
        } catch (error) {
            if (!error || error.code !== 'EADDRINUSE') {
                throw error;
            }
            if (firstPort !== 0) {
                console.warn(`honeydesigner web: 端口 ${port} 被占用，尝试 ${port + 1}`);
            }
        }
    }
    throw new Error(`找不到空闲端口（从 ${firstPort} 开始尝试了 ${maxAttempts} 个）`);
}

function openBrowser(url) {
    const command = process.platform === 'win32' ? 'cmd' : process.platform === 'darwin' ? 'open' : 'xdg-open';
    const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
    try {
        spawn(command, args, { stdio: 'ignore', detached: true }).unref();
    } catch {
        // 打开浏览器失败不影响服务；用户可手动复制下面打印的地址
    }
}

async function main() {
    const options = parseArgs(process.argv.slice(2));
    if (!fs.existsSync(path.join(WEB_ROOT, 'index.html'))) {
        console.error(`honeydesigner web: 缺少 Web 设计器文件：${WEB_ROOT}/index.html`);
        console.error('如果从源码运行，请先在仓库根执行：npm run build:web && node scripts/prepare-web-sim.js && node packages/honeydesigner/sync.js');
        process.exit(1);
    }
    const server = http.createServer(handleRequest);
    try {
        const port = await listenNear(server, options.port);
        const url = `http://${HOST}:${port}/`;
        console.log(`HoneyDesigner Web: ${url}`);
        console.log(`Serving: ${WEB_ROOT}`);
        console.log('按 Ctrl+C 停止服务。');
        if (options.open) {
            openBrowser(url);
        }
        const shutdown = () => {
            server.close(() => process.exit(0));
            setTimeout(() => process.exit(1), 1000).unref();
        };
        process.once('SIGINT', shutdown);
        process.once('SIGTERM', shutdown);
    } catch (error) {
        console.error(`honeydesigner web: 启动失败：${error instanceof Error ? error.message : String(error)}`);
        process.exit(1);
    }
}

void main();
