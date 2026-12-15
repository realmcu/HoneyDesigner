#!/usr/bin/env node
/**
 * HoneyGUI 本地设计服务
 *
 * 把浏览器版设计器（dist/web）挂到本机，并把一个本地工程目录当成它的工作区：
 *
 *   http://127.0.0.1:39300/?embed=1&ws=D:/proj/watch
 *
 * 端点：
 *   GET  /                     设计器静态站点（dist/web）
 *   GET  /api/health           存活检查
 *   GET  /api/project?ws=      工程快照（跳过 build/ 等，文件内容 base64）
 *   GET  /api/file?ws=&path=   单个文件（base64）
 *   POST /api/files?ws=        写回（{ files: [{ path, base64 }], deleted: [path] }）
 *   GET  /api/events?ws=       SSE：ui/、project.json 等变更通知
 *
 * 只监听 127.0.0.1；所有路径都必须落在 ws 指定的工程目录内。
 *
 * 两种用法：
 *   node server.mjs --workspace D:/proj/watch     （命令行，独立运行）
 *   import { startDesignerServer } from './server.mjs'  （DSH 插件进程内启动）
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_DIST = path.resolve(HERE, '..', '..', 'dist', 'web');
const DEFAULT_PORT = Number(process.env.PORT || 39300);

/** 与浏览器版 projectStore 保持一致：这些目录不读入内存 */
const SKIPPED_DIRECTORIES = new Set(['.git', 'node_modules', 'build', 'out', 'dist', '.vscode', '__pycache__']);
const MAX_FILE_BYTES = 64 * 1024 * 1024;
/**
 * 回写白名单：设计器自己会改的那几类位置。
 * src/ 是 HML 生成的 C 代码（保存后自动生成），CMakeLists.txt 也是生成物。
 */
const WRITE_PREFIXES = ['ui/', 'i18n/', 'assets/', 'src/'];
const WRITE_FILES = new Set(['project.json', 'styles.json', 'CMakeLists.txt']);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.wasm': 'application/wasm',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.ico': 'image/x-icon',
  '.map': 'application/json; charset=utf-8',
};

/** 每个服务实例的静态根与默认工程 */
const state = {
  dist: process.env.HONEYGUI_DIST ? path.resolve(process.env.HONEYGUI_DIST) : DEFAULT_DIST,
  workspace: undefined,
};

function json(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(text),
  });
  res.end(text);
}

function fail(res, status, code, message) {
  json(res, status, { ok: false, error: { code, message } });
}

/** ws 参数必须是包含 project.json 的真实目录 */
const workspaceCache = new Map();
function workspaceOf(value) {
  if (typeof value !== 'string' || value === '') return undefined;
  const cached = workspaceCache.get(value);
  if (cached !== undefined) return cached || undefined;
  let resolved = path.resolve(value);
  try { resolved = fs.realpathSync(resolved); } catch { resolved = ''; }
  const valid = resolved !== '' && fs.existsSync(path.join(resolved, 'project.json'));
  workspaceCache.set(value, valid ? resolved : '');
  return valid ? resolved : undefined;
}

function workspaceOrDefault(value) {
  return workspaceOf(value) ?? state.workspace;
}

/** 相对路径 → 工程内绝对路径；越界返回 undefined */
function resolveInside(root, relative) {
  const clean = String(relative || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (clean.split('/').some(segment => segment === '..' || segment === '')) return undefined;
  const absolute = path.resolve(root, clean);
  if (absolute !== root && !absolute.startsWith(root + path.sep)) return undefined;
  return absolute;
}

function* walk(current) {
  let entries;
  try { entries = fs.readdirSync(current, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    const full = path.join(current, entry.name);
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRECTORIES.has(entry.name)) yield* walk(full);
      continue;
    }
    let size = 0;
    try { size = fs.statSync(full).size; } catch { continue; }
    if (size > MAX_FILE_BYTES) continue;
    yield full;
  }
}

function walkFrom(root) {
  return (function* () {
    for (const absolute of walk(root)) {
      yield { absolute, relative: path.relative(root, absolute).replace(/\\/g, '/') };
    }
  })();
}

function readEntry(absolute, relative) {
  return { path: relative, base64: fs.readFileSync(absolute).toString('base64') };
}

function canWrite(relative) {
  if (WRITE_FILES.has(relative)) return true;
  return WRITE_PREFIXES.some(prefix => relative.startsWith(prefix));
}

// ---------------------------------------------------------------------------
// 静态站点
// ---------------------------------------------------------------------------

function resolveStatic(urlPath) {
  const dist = state.dist;
  const clean = decodeURIComponent(urlPath.split('?')[0]);
  const resolved = path.resolve(dist, clean === '/' ? 'index.html' : clean.replace(/^\/+/, ''));
  if (resolved !== dist && !resolved.startsWith(dist + path.sep)) return undefined;
  if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) return resolved;
  if (!path.extname(resolved)) {
    const index = path.join(dist, 'index.html');
    if (fs.existsSync(index)) return index;
  }
  return undefined;
}

function serveStatic(req, res, url) {
  const index = path.join(state.dist, 'index.html');
  if (!fs.existsSync(index)) {
    return fail(res, 503, 'NOT_BUILT', `dist/web is missing (${state.dist}); run npm run build:web`);
  }
  const file = resolveStatic(url);
  if (!file) return fail(res, 404, 'NOT_FOUND', `no static file for ${url}`);
  const type = MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
  res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  if (req.method === 'HEAD') return res.end();
  fs.createReadStream(file).pipe(res);
}

// ---------------------------------------------------------------------------
// SSE 变更通知
// ---------------------------------------------------------------------------

const watchers = new Map();
function watchWorkspace(root) {
  const existing = watchers.get(root);
  if (existing) return existing;
  const clients = new Set();
  let timer;
  const pending = new Set();
  const notify = relative => {
    pending.add(relative);
    clearTimeout(timer);
    timer = setTimeout(() => {
      const payload = JSON.stringify({ paths: [...pending] });
      pending.clear();
      for (const client of clients) client.write(`data: ${payload}\n\n`);
    }, 120);
  };
  let watcher;
  try {
    watcher = fs.watch(root, { recursive: true }, (_event, filename) => {
      if (!filename) return;
      const relative = String(filename).replace(/\\/g, '/');
      if (relative.split('/').some(segment => SKIPPED_DIRECTORIES.has(segment))) return;
      if (!/\.(hml|json|txt|md|csv|xml)$/i.test(relative)) return;
      notify(relative);
    });
  } catch (error) {
    console.warn(`[watch] ${root}: ${error.message}`);
  }
  const handle = { clients, close: () => { watcher?.close(); watchers.delete(root); } };
  watchers.set(root, handle);
  return handle;
}

function openEvents(req, res, root) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-store',
    Connection: 'keep-alive',
  });
  res.write('retry: 1000\n\n');
  const handle = watchWorkspace(root);
  handle.clients.add(res);
  const keepAlive = setInterval(() => res.write(': ping\n\n'), 25000);
  req.on('close', () => {
    clearInterval(keepAlive);
    handle.clients.delete(res);
    if (handle.clients.size === 0) handle.close();
  });
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

async function readBody(req, limit = 64 * 1024 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > limit) throw new Error('BODY_TOO_LARGE');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function createHandler() {
  return async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const ws = workspaceOrDefault(url.searchParams.get('ws'));

    try {
      if (url.pathname === '/api/health') {
        return json(res, 200, {
          ok: true,
          dist: fs.existsSync(path.join(state.dist, 'index.html')),
          workspace: ws ?? null,
          port: req.socket.localPort,
        });
      }

      if (url.pathname.startsWith('/api/') && !ws) {
        return fail(res, 400, 'NO_WORKSPACE', 'ws must be an existing project directory containing project.json');
      }

      if (url.pathname === '/api/project' && req.method === 'GET') {
        const files = [];
        for (const entry of walkFrom(ws)) files.push(readEntry(entry.absolute, entry.relative));
        return json(res, 200, { ok: true, root: ws, name: path.basename(ws), files });
      }

      if (url.pathname === '/api/file' && req.method === 'GET') {
        const relative = String(url.searchParams.get('path') || '').replace(/\\/g, '/');
        const absolute = resolveInside(ws, relative);
        if (!absolute || !fs.existsSync(absolute)) return fail(res, 404, 'FILE_NOT_FOUND', relative);
        return json(res, 200, { ok: true, ...readEntry(absolute, relative) });
      }

      if (url.pathname === '/api/files' && req.method === 'POST') {
        const body = JSON.parse((await readBody(req)) || '{}');
        const written = [];
        for (const file of body.files || []) {
          const relative = String(file.path || '').replace(/\\/g, '/');
          if (!canWrite(relative)) return fail(res, 403, 'WRITE_OUTSIDE_PROJECT', relative);
          const absolute = resolveInside(ws, relative);
          if (!absolute) return fail(res, 400, 'BAD_PATH', relative);
          fs.mkdirSync(path.dirname(absolute), { recursive: true });
          fs.writeFileSync(absolute, Buffer.from(String(file.base64 || ''), 'base64'));
          written.push(relative);
        }
        const deleted = [];
        for (const relative of body.deleted || []) {
          if (!canWrite(String(relative))) return fail(res, 403, 'WRITE_OUTSIDE_PROJECT', String(relative));
          const absolute = resolveInside(ws, String(relative));
          if (absolute) {
            fs.rmSync(absolute, { force: true });
            deleted.push(String(relative));
          }
        }
        return json(res, 200, { ok: true, written, deleted });
      }

      if (url.pathname === '/api/events' && req.method === 'GET') {
        return openEvents(req, res, ws);
      }

      if (url.pathname.startsWith('/api/')) {
        return fail(res, 404, 'UNKNOWN_ENDPOINT', url.pathname);
      }

      if (req.method !== 'GET' && req.method !== 'HEAD') {
        return fail(res, 405, 'METHOD_NOT_ALLOWED', req.method || 'GET');
      }
      return serveStatic(req, res, url.pathname);
    } catch (error) {
      console.error(`[api] ${url.pathname}:`, error);
      return fail(res, 500, 'INTERNAL_ERROR', error instanceof Error ? error.message : String(error));
    }
  };
}

/**
 * 启动设计服务。
 * @param {object} [options]
 * @param {number} [options.port] 0 表示由系统分配
 * @param {string} [options.dist] 静态站点目录（默认仓库 dist/web）
 * @param {string} [options.workspace] 默认工程目录
 */
export function startDesignerServer(options = {}) {
  const { port = DEFAULT_PORT } = options;
  if (options.dist) state.dist = path.resolve(options.dist);
  if (options.workspace) {
    const resolved = workspaceOf(String(options.workspace));
    if (!resolved) throw new Error(`workspace is not a HoneyGUI project: ${options.workspace}`);
    state.workspace = resolved;
  }
  const server = http.createServer(createHandler());
  return listenPreferred(server, port).then(actual => ({
    port: actual,
    url: `http://127.0.0.1:${actual}/`,
    workspace: state.workspace,
    dist: state.dist,
    close: () => new Promise(done => server.close(() => done())),
  }));
}

/** 试一个端口：失败时只 reject，不留下监听 */
function listenOnce(server, port) {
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
    server.listen(port, '127.0.0.1');
  });
}

/**
 * 优先用配置的端口；被占用就往后试 10 个。
 *
 * 同一台机器开多个 DSH 窗口、或端口被别的调试进程占着时，插件不应该整个失效——
 * 实际端口会通过 /plugins/honeygui/url 返回，页面地址跟着变。
 */
async function listenPreferred(server, preferred) {
  const first = Number.isInteger(preferred) && preferred >= 0 ? preferred : DEFAULT_PORT;
  for (let offset = 0; offset <= 10; offset++) {
    const candidate = first === 0 ? 0 : first + offset;
    try {
      return await listenOnce(server, candidate);
    } catch (error) {
      if (!error || error.code !== 'EADDRINUSE') {
        throw error;
      }
      console.warn(`[honeygui] port ${candidate} is in use, trying ${candidate + 1}`);
    }
  }
  throw new Error(`no free port near ${first}`);
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--port') out.port = Number(argv[++i]);
    else if (arg === '--workspace' || arg === '--ws') out.workspace = argv[++i];
    else if (arg === '--dist') out.dist = argv[++i];
  }
  return out;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = parseArgs(process.argv.slice(2));
  startDesignerServer({
    port: args.port ?? DEFAULT_PORT,
    dist: args.dist,
    workspace: args.workspace ?? process.env.HONEYGUI_WORKSPACE,
  }).then(handle => {
    console.log(`workspace: ${handle.workspace ?? '<pass ?ws= or --workspace>'}`);
  }).catch(error => {
    console.error(error);
    process.exit(1);
  });
}
