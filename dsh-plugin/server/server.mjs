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
import os from 'node:os';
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

/**
 * 选区缓存放在**进程级**，不能挂模块变量。
 *
 * 插件每次激活都重新 import 本模块（index.js 用 `?v=` 打散 ESM 缓存），每个实例于是
 * 各有一份内存；而面板 iframe 可能还连着上一个实例（旧端口），它 POST 的选区落在旧
 * 实例里，agent 的工具却去新实例找——两边都"正常"，但永远读不到。
 * 2026-12-15 那次"点了控件却读不到"就是这个原因（数据其实在 39300，工具读 39301）。
 */
const SELECTION_KEY = Symbol.for('honeygui.designer.selection');
/**
 * 仍然活着的设计服务实例。插件每次激活都会新建一个，而旧实例可能因为面板的 SSE
 * 长连接没断开而继续监听、继续持有旧代码——于是面板打到旧实例、工具读新实例，
 * 表现就是"点了没反应"。新实例启动时先把旧的关掉，保证同时只有一个。
 */
const SERVERS_KEY = Symbol.for('honeygui.designer.servers');
const liveServers = (globalThis[SERVERS_KEY] ??= new Set());

/**
 * 磁盘根列表：枚举 A–Z，只留真实存在的盘——用户机器上没有 E: 就不会出现 E:，
 * 有 F: 就自动出现 F:。探测一次后缓存（进程级），翻目录时不再重复 stat 24 个盘符。
 */
const DRIVE_ROOTS_KEY = Symbol.for('honeygui.designer.driveRoots');

function driveRoots() {
  if (globalThis[DRIVE_ROOTS_KEY] !== undefined) {
    return globalThis[DRIVE_ROOTS_KEY];
  }
  const roots = [];
  if (process.platform === 'win32') {
    for (const letter of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ') {
      const drive = `${letter}:\\`;
      try {
        if (fs.existsSync(drive)) {
          roots.push({ name: drive, path: drive });
        }
      } catch {
        // 没权限/不存在的盘直接跳过
      }
    }
  } else {
    roots.push({ name: '/', path: '/' });
  }
  globalThis[DRIVE_ROOTS_KEY] = roots;
  return roots;
}

/** 每个服务实例的静态根与默认工程 */
const state = {
  dist: process.env.HONEYGUI_DIST ? path.resolve(process.env.HONEYGUI_DIST) : DEFAULT_DIST,
  workspace: undefined,
  /**
   * 设计器推送的实时选区，按工程目录分键（进程级共享，见上面的 SELECTION_KEY）。
   * VS Code 版是宿主主动问、webview 答；这里反过来，页面变化后 POST 上来（见
   * src/web/host/selectionPush.ts），agent 的 honeygui_selection 工具读这份。
   */
  selection: (globalThis[SELECTION_KEY] ??= new Map()),
  /**
   * 宿主注入的仿真能力（编译 + 启动原生窗口），由 index.js 提供：
   * `{ start(ws, options), status(ws), launch(ws) }`。纯静态托管没有它，端点返回 501。
   */
  simulation: undefined,
  /**
   * 宿主注入的目录选择能力（弹系统原生对话框，拿真实路径），由 index.js 提供：
   * `pick(options) => Promise<{ ok, path?, error? }>`。
   * 面板 iframe 是跨源的，浏览器的 showDirectoryPicker 在那里被禁止，所以必须由宿主代选。
   */
  pickDirectory: undefined,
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

      // 能力探测：让面板/工具能问"这个实例能做什么"，不用触发真正的动作
      if (url.pathname === '/api/capabilities' && req.method === 'GET') {
        return json(res, 200, {
          ok: true,
          picker: typeof state.pickDirectory === 'function',
          simulation: Boolean(state.simulation),
          workspace: state.workspace ?? null,
          port: req.socket.localPort,
        });
      }

      // 面板里的「打开本地文件夹」：面板是跨源 iframe，浏览器的 showDirectoryPicker 被禁；
      // 宿主的原生对话框在 Electron 下又可能不显示、把窗口卡黑。所以宿主自己用 fs 列目录，
      // 让设计器在面板内画一个选择器——观感和位置都跟网页版一致，且不依赖任何模态框。
      // 这个端点必须在 ws 守卫之前：挑工程的时候还没有 ws。
      if (url.pathname === '/api/browse' && req.method === 'GET') {
        const requested = url.searchParams.get('path');
        const target = requested ? path.resolve(requested) : os.homedir();
        try {
          if (!fs.statSync(target).isDirectory()) {
            return fail(res, 400, 'NOT_A_DIRECTORY', target);
          }
        } catch {
          return fail(res, 404, 'NOT_FOUND', target);
        }
        const entries = [];
        for (const entry of fs.readdirSync(target, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue;
          // 隐藏目录与依赖目录不进列表，免得一屏全是噪音
          if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
          const full = path.join(target, entry.name);
          let isProject = false;
          try {
            isProject = fs.existsSync(path.join(full, 'project.json'));
          } catch {
            isProject = false;
          }
          entries.push({ name: entry.name, path: full, isProject });
        }
        // 含 project.json 的目录排前面：用户的意图通常是"打开一个工程"
        entries.sort((a, b) => Number(b.isProject) - Number(a.isProject) || a.name.localeCompare(b.name));
        const parentDir = path.dirname(target);
        return json(res, 200, {
          ok: true,
          path: target,
          parent: parentDir === target ? null : parentDir,
          home: os.homedir(),
          roots: driveRoots(),
          entries,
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

      // 完整仿真：面板里点「完整仿真」时走这里，由宿主编译并启动原生窗口。
      // 浏览器内 WASM 编译只存在于没有后端的纯静态托管，DSH 里不需要那 115MB。
      if (url.pathname === '/api/simulate' && req.method === 'POST') {
        if (!state.simulation || typeof state.simulation.start !== 'function') {
          return fail(res, 501, 'NO_SIMULATOR', 'this host does not provide compilation');
        }
        const body = JSON.parse((await readBody(req)) || '{}');
        const started = await state.simulation.start(ws, { launch: body.launch !== false });
        return json(res, 200, started);
      }

      if (url.pathname === '/api/simulate/status' && req.method === 'GET') {
        const status = state.simulation && typeof state.simulation.status === 'function'
          ? state.simulation.status(ws)
          : { ok: true, state: 'unavailable' };
        return json(res, 200, status);
      }

      // 编译完成后再单独请求启动：面板点「停止」时不再调它，就不会有窗口冒出来
      if (url.pathname === '/api/simulate/launch' && req.method === 'POST') {
        if (!state.simulation || typeof state.simulation.launch !== 'function') {
          return fail(res, 501, 'NO_SIMULATOR', 'this host does not provide compilation');
        }
        const launched = state.simulation.launch(ws);
        return json(res, 200, launched);
      }

      // 面板里「打开本地文件夹」：由宿子弹系统原生对话框拿真实路径。
      // iframe 跨源，浏览器的 showDirectoryPicker 在这里会被拒绝（Chrome 明确禁止）。
      if (url.pathname === '/api/pick-directory' && req.method === 'POST') {
        if (typeof state.pickDirectory !== 'function') {
          return fail(res, 501, 'NO_PICKER', 'this host cannot pick a directory');
        }
        const picked = await state.pickDirectory();
        return json(res, 200, picked);
      }

      // 设计器推送的实时选区：VS Code 版由宿主主动索取，这里由页面主动上报
      // （src/web/host/selectionPush.ts）。agent 的 honeygui_selection 工具读它。
      if (url.pathname === '/api/selection' && req.method === 'POST') {
        const body = JSON.parse((await readBody(req)) || '{}');
        if (body && body.clear === true) {
          state.selection.delete(ws);
          return json(res, 200, { ok: true, cleared: true });
        }
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          return fail(res, 400, 'BAD_SELECTION', 'selection must be an object');
        }
        // workspace/receivedAt 由宿主补：页面不知道自己的目录，也可能被伪造
        state.selection.set(ws, { ...body, workspace: ws, receivedAt: Date.now() });
        return json(res, 200, { ok: true });
      }

      if (url.pathname === '/api/selection' && req.method === 'GET') {
        return json(res, 200, { ok: true, selection: state.selection.get(ws) ?? null });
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
  if (options.simulation) {
    state.simulation = options.simulation;
  }
  if (typeof options.pickDirectory === 'function') {
    state.pickDirectory = options.pickDirectory;
  }
  const server = http.createServer(createHandler());
  return (async () => {
    // 先关掉上一个实例：否则旧实例会继续占着端口、跑着旧代码，
    // 面板可能连的是它，而插件/工具读的是新实例（"点了没反应"就是这么来的）。
    for (const previous of [...liveServers]) {
      try {
        await previous.close();
      } catch {
        // 关不掉也继续：下面 listenPreferred 会自动顺延端口
      }
      liveServers.delete(previous);
    }

    const actual = await listenPreferred(server, port);
    const handle = {
      port: actual,
      url: `http://127.0.0.1:${actual}/`,
      workspace: state.workspace,
      dist: state.dist,
      /** 读某个工程最近一次上报的选区快照；没有就 undefined */
      readSelection: ws => state.selection.get(ws),
      /**
       * 读**最近一次**选区，不关心是哪个工程。
       * agent 问"我选了什么"时，用户不必报路径，插件也不必猜是哪个工作区。
       */
      readLatestSelection: () => {
        let latest;
        for (const [ws, snapshot] of state.selection) {
          const at = Number(snapshot?.capturedAt ?? snapshot?.receivedAt ?? 0);
          if (!latest || at > latest.at) {
            latest = { ws, snapshot, at };
          }
        }
        return latest;
      },
      // SSE 长连接（/api/events）会让 server.close() 一直等下去，端口永不释放 →
      // 旧实例继续活着、panel 可能还连着它。先主动断开所有连接再关，端口立即归还。
      close: () => new Promise(done => {
        liveServers.delete(handle);
        server.closeAllConnections?.();
        server.close(() => done());
      }),
    };
    liveServers.add(handle);
    return handle;
  })();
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
