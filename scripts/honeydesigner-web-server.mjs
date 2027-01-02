#!/usr/bin/env node
/**
 * HoneyGUI 本地设计服务
 *
 * 把浏览器版设计器（web/）挂到本机，并把一个本地工程目录当成它的工作区：
 *
 *   http://127.0.0.1:39300/?embed=1&ws=D:/proj/watch
 *
 * 端点：
 *   GET  /                     设计器静态站点（web/）
 *   GET  /api/health           存活检查
 *   GET  /api/project?ws=      工程快照（跳过 build/ 等，文件内容 base64）
 *   GET  /api/file?ws=&path=   单个文件（base64）
 *   POST /api/files?ws=        写回（{ files: [{ path, base64 }], deleted: [path] }）
 *   GET  /api/events?ws=       SSE：ui/、project.json 等变更通知
 *   GET  /api/browse?path=     列目录（面板里的「打开本地文件夹」与新建工程选位置）
 *   POST /api/create-project   新建工程（{ parent, name, files }，只建新文件夹，不覆盖）
 *   POST /api/simulate/stop?ws=  停止仿真：关掉仿真窗口，编译中则编完不启动
 *   POST /api/check-projects   最近工程里哪些目录已不存在（{ paths } → { missing }）
 *   POST /api/convert?ws=      转换资源（assets/ → build/，打包 romfs；不生成代码、不编译）
 *   GET  /api/variants?ws=     方案列表（.honeygui/variants 下的快照）
 *   POST /api/variants?ws=     保存当前状态为方案（{ name, note, source, basedOn }）
 *   POST /api/variants/apply?ws=  采用方案（{ id, backup }：先自动备份当前状态，再写回快照）
 *   POST /api/variants/delete?ws= 删除方案（{ id }）
 *   POST /api/variants/clean?ws=  清理自动备份（和当前设计一样的那份保留）
 *   POST /api/variants/compare/{start|preview|keep|cancel}?ws=  对比：预览方案，最后用这一版或放弃回到起点
 *   GET  /api/variants/hml?ws=&id=  方案入口 HML 原文（缩略图用）
 *   GET  /variants-panel?ws=   设计模式左栏的方案面板页
 *
 * 只监听 127.0.0.1。每个服务实例启动时生成随机访问令牌，所有请求（包括静态页、读接口、
 * SSE 与方案面板）都要带令牌或令牌换来的 HttpOnly Cookie。令牌只由已登录 DSH 的
 * /plugins/honeygui/url 路由下发；入口 URL 带 ?hg_auth=，首次响应设置 HttpOnly Cookie，
 * 供 DSH 里跨站 iframe 的后续脚本和接口请求继续鉴权。
 * 除 browse / create-project 外，所有文件路径都必须落在 ws 指定的工程目录内（含符号链接检查）。
 * 浏览器标记为跨站或 Origin 不一致的写请求一律拒绝（见 isCrossSiteWrite）。
 *
 * 两种用法：
 *   node server.mjs --workspace D:/proj/watch     （命令行，独立运行）
 *   import { startDesignerServer } from './honeydesigner-web-server.mjs'
 */
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  listVariants, saveVariant, applyVariant, deleteVariant, readVariantHml, cleanAutoBackups,
  readCompare, startCompare, previewVariant, keepCompare, cancelCompare, dedupeVariants,
} from './honeydesigner-variants.mjs';

/** 已经合并过重复方案的工程（每个服务进程每个工程只做一次） */
const dedupedWorkspaces = new Set();

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_DIST = path.resolve(HERE, '..', 'web');
/** 设计模式左栏的方案面板（纯 HTML，随插件分发） */
const VARIANTS_PANEL = path.join(HERE, 'honeydesigner-variants-panel.html');
const SIM_PANEL = path.join(HERE, 'honeydesigner-sim-panel.html');
const DEFAULT_PORT = Number(process.env.PORT || 39300);

/** 与浏览器版 projectStore 保持一致：这些目录不读入内存 */
const SKIPPED_DIRECTORIES = new Set(['.git', 'node_modules', 'build', 'out', 'dist', '.vscode', '__pycache__', '.honeygui']);
const MAX_FILE_BYTES = 64 * 1024 * 1024;
/**
 * 回写白名单：设计器自己会改的那几类位置。
 * src/ 是 HML 生成的 C 代码（保存后自动生成），CMakeLists.txt 也是生成物。
 */
const WRITE_PREFIXES = ['ui/', 'i18n/', 'assets/', 'src/'];
const WRITE_FILES = new Set(['project.json', 'styles.json', 'CMakeLists.txt']);
/** 新建工程额外允许的文件（工程骨架里的说明文档；日常回写不需要它） */
const CREATE_FILES = new Set(['README.md']);
/** 与浏览器版 PROJECT_NAME_PATTERN 一致：工程名也是文件夹名 */
const PROJECT_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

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
   * 已经通过这个设计服务实例访问过的工程。只有带本次访问令牌的请求才会走到
   * workspaceOf（未授权请求在入口就被挡下），所以这里记录的是用户确实在设计器里
   * 打开过的工程；宿主工具用它与 DSH 工作区、配置的 workspace 一起限定 project 参数。
   */
  openedWorkspaces: new Set(),
  /**
   * 宿主注入的仿真能力（编译 + 启动原生窗口），由 index.js 提供：
   * `{ start(ws, options), status(ws), launch(ws) }`。纯静态托管没有它，端点返回 501。
   */
  simulation: undefined,
  /**
   * 宿主注入的资源转换能力（无头引擎转 assets/、打包 romfs），由 index.js 提供：
   * `(ws) => Promise<{ ok, artifacts?, durationMs?, error? }>`。没有它时端点返回 501。
   */
  convertResources: undefined,
  /**
   * 宿主注入的清理能力（删 build/ 与生成的 C 文件，保留用户代码），由 index.js 提供：
   * `(ws, { deep }) => { ok, removed?, error? }`。没有它时端点返回 501。
   */
  cleanProject: undefined,
  /**
   * 宿主注入的目录选择能力（弹系统原生对话框，拿真实路径），由 index.js 提供：
   * `pick(options) => Promise<{ ok, path?, error? }>`。
   * 面板 iframe 是跨源的，浏览器的 showDirectoryPicker 在那里被禁止，所以必须由宿主代选。
   */
  pickDirectory: undefined,
  /**
   * 宿主注入的仿真检查能力（转发到仿真进程内的 hd_inspect 服务、读仿真日志），由 index.js 提供：
   * `{ request(ws, method, path, payload), running(ws), log(ws, sinceLine) }`。仿真视图 /sim-panel 用它。
   */
  simInspect: undefined,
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
  // 命中缓存也要确认工程还在：用户删掉工程目录后不能继续把它当有效工程
  if (cached && fs.existsSync(path.join(cached, 'project.json'))) {
    state.openedWorkspaces.add(cached);
    return cached;
  }
  if (cached === '') return undefined;
  workspaceCache.delete(value);
  let resolved = path.resolve(value);
  try { resolved = fs.realpathSync(resolved); } catch { resolved = ''; }
  const valid = resolved !== '' && fs.existsSync(path.join(resolved, 'project.json'));
  workspaceCache.set(value, valid ? resolved : '');
  if (valid) state.openedWorkspaces.add(resolved);
  return valid ? resolved : undefined;
}

function workspaceOrDefault(value) {
  return workspaceOf(value) ?? state.workspace;
}

/** 相对路径 → 工程内绝对路径；越界或经过符号链接/联接点返回 undefined */
function resolveInside(root, relative) {
  const clean = String(relative || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (clean.split('/').some(segment => segment === '..' || segment === '')) return undefined;
  const absolute = path.resolve(root, clean);
  if (absolute !== root && !absolute.startsWith(root + path.sep)) return undefined;
  // 不只比对字面路径：工程里指向外面的 symlink / Windows junction 也会让读写落到 root 外。
  // 逐级 lstat，经过任一链接就拒绝（不存在的新路径允许，供新建文件和目录用）。
  let current = root;
  for (const segment of clean.split('/')) {
    current = path.join(current, segment);
    try {
      if (fs.lstatSync(current).isSymbolicLink()) return undefined;
    } catch (error) {
      if (error && error.code === 'ENOENT') break;
      return undefined;
    }
  }
  return absolute;
}

function* walk(current) {
  let entries;
  try { entries = fs.readdirSync(current, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    const full = path.join(current, entry.name);
    // 项目快照不跟随符号链接：工程里一个指向 ~/.ssh 的链接不能变成 /api/project 的读取通道。
    if (entry.isSymbolicLink()) continue;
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

/**
 * 在 parent 下新建工程文件夹 name 并写入 files（[{ path, base64 }]）。
 * 拒绝：父目录不存在、名字不合法、同名文件夹已存在、文件越界或不在骨架白名单。
 * 写到一半失败时删掉这次新建的文件夹，不留半成品（文件夹是本次新建的，删它不会碰到用户已有内容）。
 * 导出供单测使用。
 */
export function createProject({ parent, name, files } = {}) {
  const reject = (status, code, message) => ({ ok: false, status, code, message });
  if (typeof parent !== 'string' || parent === '' || !path.isAbsolute(parent)) {
    return reject(400, 'BAD_PARENT', 'parent must be an absolute directory path');
  }
  if (typeof name !== 'string' || !PROJECT_NAME.test(name)) {
    return reject(400, 'BAD_NAME', 'name may only contain letters, digits and underscores, and must not start with a digit');
  }
  if (!Array.isArray(files) || files.length === 0) {
    return reject(400, 'NO_FILES', 'files must be a non-empty array');
  }
  let parentDir;
  try {
    parentDir = fs.realpathSync(path.resolve(parent));
    if (!fs.statSync(parentDir).isDirectory()) return reject(400, 'NOT_A_DIRECTORY', parentDir);
  } catch {
    return reject(404, 'NOT_FOUND', parent);
  }
  const target = path.join(parentDir, name);
  if (fs.existsSync(target)) {
    return reject(409, 'ALREADY_EXISTS', target);
  }
  const plan = [];
  for (const file of files) {
    const relative = String(file && file.path || '').replace(/\\/g, '/');
    if (!canWrite(relative) && !CREATE_FILES.has(relative)) {
      return reject(403, 'WRITE_OUTSIDE_PROJECT', relative);
    }
    const absolute = resolveInside(target, relative);
    if (!absolute) return reject(400, 'BAD_PATH', relative);
    plan.push({ relative, absolute, data: Buffer.from(String(file.base64 || ''), 'base64') });
  }
  if (!plan.some(entry => entry.relative === 'project.json')) {
    return reject(400, 'NO_PROJECT_JSON', 'files must include project.json');
  }
  try {
    // 不带 recursive：父目录必须已存在，且 name 存在时会报 EEXIST（与上面的检查之间被抢先创建也不会覆盖）
    fs.mkdirSync(target);
  } catch (error) {
    return reject(error && error.code === 'EEXIST' ? 409 : 500, error && error.code === 'EEXIST' ? 'ALREADY_EXISTS' : 'CREATE_FAILED', target);
  }
  try {
    for (const entry of plan) {
      fs.mkdirSync(path.dirname(entry.absolute), { recursive: true });
      fs.writeFileSync(entry.absolute, entry.data, { flag: 'wx' });
    }
  } catch (error) {
    fs.rmSync(target, { recursive: true, force: true });
    return reject(500, 'CREATE_FAILED', error instanceof Error ? error.message : String(error));
  }
  return { ok: true, path: target, written: plan.map(entry => entry.relative) };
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
    return fail(res, 503, 'NOT_BUILT', `web/ is missing (${state.dist}); run npm run build after preparing HoneyDesigner`);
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

/**
 * 浏览器对同一个 host:port 最多开 6 条 HTTP/1.1 连接。每个设计器 iframe（DSH 里每个会话
 * 一个，切走后仍保留）都开一条 /api/events 长连接，开满 6 条后，其余请求——快速预览拉文件、
 * 停止仿真、方案栏——全都排队等不到，表现为「编译很久」「停不下来」「读取方案失败」。
 *
 * 所以全服务同时只保留 MAX_EVENT_STREAMS 条事件流：来了新的就关掉最旧的（新的就是用户刚
 * 打开或刚重载的那个设计器），并让被关掉的一方隔 EVICTED_RETRY_MS 再重连。重连时带上
 * Last-Event-ID，服务把这期间漏掉的变更补发给它，所以不丢变更。
 */
const MAX_EVENT_STREAMS = 2;
const STREAM_RETRY_MS = 1000;
const EVICTED_RETRY_MS = 60000;
/** 每个工程最近的变更记录（补发用）：保留最近 CHANGE_LOG_SIZE 批 */
const CHANGE_LOG_SIZE = 200;
/** 工程没人订阅后，监听再保留多久（期间的变更照样记下，供重连补发） */
const WATCH_LINGER_MS = 5 * 60 * 1000;
/** 当前打开的事件流，按打开先后排列（最旧的在前） */
const openStreams = [];

const watchers = new Map();
function watchWorkspace(root) {
  const existing = watchers.get(root);
  if (existing) {
    clearTimeout(existing.lingerTimer);
    return existing;
  }
  const clients = new Set();
  /** 变更记录：[{ id, paths }]，id 递增 */
  const log = [];
  let nextId = 1;
  let timer;
  const pending = new Set();
  const send = (client, entry) => {
    try {
      if (client.destroyed || client.writableEnded) {
        clients.delete(client);
        return;
      }
      client.write(`id: ${entry.id}\ndata: ${JSON.stringify({ paths: entry.paths })}\n\n`);
    } catch {
      // 设计器刚重载时旧连接可能已断：写失败就把它移出，不能让异常冒出去
      clients.delete(client);
    }
  };
  const notify = relative => {
    pending.add(relative);
    clearTimeout(timer);
    timer = setTimeout(() => {
      const entry = { id: nextId++, paths: [...pending] };
      pending.clear();
      log.push(entry);
      if (log.length > CHANGE_LOG_SIZE) log.splice(0, log.length - CHANGE_LOG_SIZE);
      for (const client of [...clients]) send(client, entry);
    }, 120);
  };
  /**
   * 重连补发：把 lastId 之后的变更合并成一条发给它。
   * lastId 比记录还旧（太久没连上）时补发记录里的全部路径；比当前还新（服务重启过）时不补。
   */
  const replay = (client, lastId) => {
    if (!Number.isInteger(lastId) || lastId <= 0) return;
    const missed = log.filter(entry => entry.id > lastId);
    if (missed.length === 0) return;
    const paths = [...new Set(missed.flatMap(entry => entry.paths))];
    send(client, { id: missed[missed.length - 1].id, paths });
  };
  let watcher;
  let closed = false;
  const open = () => {
    try {
      watcher = fs.watch(root, { recursive: true }, (_event, filename) => {
        if (!filename) return;
        const relative = String(filename).replace(/\\/g, '/');
        if (relative.split('/').some(segment => SKIPPED_DIRECTORIES.has(segment))) return;
        // 界面文件之外，图片 / 字体等二进制资源也要推送：设计器打开后由 AI 新增或替换的资源
        // 要经 SSE 进到页面的内存文件系统，否则快速预览转换时会报「Font file does not exist」
        if (!/\.(hml|json|txt|md|csv|xml|png|jpe?g|bmp|gif|webp|svg|ttf|otf|woff2?|bin|mp4|avi|mov|webm|mkv|glb|gltf|obj)$/i.test(relative)) return;
        notify(relative);
      });
      // 必须挂 error：采用方案会整体删掉再重建 ui/ 等目录，Windows 上监听可能因此报错，
      // 没人接的 'error' 事件会直接抛出、拖垮整个插件进程（之后所有请求都没有响应）。
      // 出错就关掉、过一会儿重新监听。
      watcher.on('error', error => {
        console.warn(`[watch] ${root}: ${error && error.message ? error.message : error}; reopening`);
        try { watcher.close(); } catch { /* 已关闭 */ }
        if (!closed) setTimeout(() => { if (!closed) open(); }, 500);
      });
    } catch (error) {
      console.warn(`[watch] ${root}: ${error.message}`);
    }
  };
  open();
  const handle = {
    clients,
    replay,
    lingerTimer: undefined,
    get lastId() { return nextId - 1; },
    close: () => { closed = true; clearTimeout(handle.lingerTimer); watcher?.close(); watchers.delete(root); },
    /** 没人订阅了：监听再留一会儿，期间的变更记下来，被挤掉的设计器重连时能补上 */
    release: () => {
      clearTimeout(handle.lingerTimer);
      handle.lingerTimer = setTimeout(() => {
        if (clients.size === 0) handle.close();
      }, WATCH_LINGER_MS);
      handle.lingerTimer.unref?.();
    },
  };
  watchers.set(root, handle);
  return handle;
}

function openEvents(req, res, root) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-store',
    Connection: 'keep-alive',
  });
  res.write(`retry: ${STREAM_RETRY_MS}\n\n`);
  const handle = watchWorkspace(root);
  handle.clients.add(res);
  // 重连时补发断开期间的变更；首次连接没有 Last-Event-ID，告诉它当前的序号
  const lastEventId = Number(req.headers['last-event-id']);
  if (Number.isInteger(lastEventId) && lastEventId > 0) {
    handle.replay(res, lastEventId);
  } else if (handle.lastId > 0) {
    res.write(`id: ${handle.lastId}\n\n`);
  }
  let ended = false;
  let keepAlive;
  const stream = {};
  const end = () => {
    if (ended) return;
    ended = true;
    clearInterval(keepAlive);
    const index = openStreams.indexOf(stream);
    if (index >= 0) openStreams.splice(index, 1);
    handle.clients.delete(res);
    if (handle.clients.size === 0) handle.release();
  };
  /** 让出连接：告诉浏览器隔一阵再连，然后关闭 */
  stream.evict = () => {
    try {
      res.write(`retry: ${EVICTED_RETRY_MS}\n\n`);
      res.end();
    } catch {
      // 已断开
    }
    end();
  };
  keepAlive = setInterval(() => {
    try {
      res.write(': ping\n\n');
    } catch {
      end();
    }
  }, 25000);
  req.on('close', end);
  // 写到已断开的连接会在 res 上报 error；必须接住，否则拖垮整个服务
  res.on('error', end);
  // 超过上限：关掉最旧的几条（它们属于切走的会话或重载前的页面）
  openStreams.push(stream);
  while (openStreams.length > MAX_EVENT_STREAMS) {
    openStreams[0].evict();
  }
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

/** 关掉工程的仿真窗口（宿主提供停止能力时）；切换方案前调用，失败不影响切换 */
function stopHostedSimulation(ws) {
  try {
    if (state.simulation && typeof state.simulation.stop === 'function') state.simulation.stop(ws);
  } catch {
    // 关不掉也继续切换
  }
}

/**
 * 跨站写请求拦截：服务只监听 127.0.0.1，但用户浏览器里任何网页都能对它发
 * 「简单请求」（text/plain 的 POST 不需要 CORS 预检），借此改写工程文件或采用方案。
 * 设计器页面与 API 同源，浏览器会标 Sec-Fetch-Site: same-origin、Origin 与 Host 一致；
 * 命令行 / 测试（node fetch、curl）不带这两个头，照常放行。
 * @returns {boolean} true 表示应拒绝
 */
export function isCrossSiteWrite(req) {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return false;
  const header = name => {
    const value = req.headers[name];
    return typeof value === 'string' ? value : Array.isArray(value) ? value[0] : undefined;
  };
  const site = header('sec-fetch-site');
  if (site !== undefined && site !== 'same-origin' && site !== 'none') return true;
  const origin = header('origin');
  if (origin !== undefined) {
    const host = header('host');
    try {
      return !host || new URL(origin).host !== host;
    } catch {
      return true;
    }
  }
  return false;
}

/** iframe 的入口 URL 带它；服务端验过后换成 HttpOnly Cookie。 */
const DESIGNER_AUTH_PARAM = 'hg_auth';

/** 每个服务实例一份，DSH 重载插件会得到新令牌，旧页面随即失效。 */
function createDesignerAuth() {
  return {
    token: crypto.randomBytes(32).toString('base64url'),
    cookieName: `honeygui_designer_${crypto.randomBytes(6).toString('hex')}`,
  };
}

function requestHeader(req, name) {
  const value = req.headers[name];
  return typeof value === 'string' ? value : Array.isArray(value) ? value[0] : undefined;
}

function sameSecret(presented, expected) {
  if (typeof presented !== 'string' || typeof expected !== 'string') return false;
  const a = Buffer.from(presented);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function cookieValue(header, name) {
  if (typeof header !== 'string') return undefined;
  for (const part of header.split(';')) {
    const at = part.indexOf('=');
    if (at === -1) continue;
    if (part.slice(0, at).trim() === name) return part.slice(at + 1).trim();
  }
  return undefined;
}

/**
 * DNS rebinding 防护：服务只认本机 Host。攻击者把自己的域名解析到 127.0.0.1 时，
 * 浏览器仍会带那个域名作 Host，在这里被拒绝；端口不参与判断，SSH 转发也能用。
 */
function isLoopbackHost(req) {
  const host = requestHeader(req, 'host');
  if (!host) return false;
  try {
    const hostname = new URL(`http://${host}`).hostname.replace(/\.$/, '').toLowerCase();
    return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]';
  } catch {
    return false;
  }
}

/**
 * 所有设计服务请求的准入检查。授权来源有三个，都必须带同一个每实例随机令牌：
 *   - iframe 入口 URL 的 ?hg_auth=（只由 DSH 已认证路由下发）
 *   - 首次访问后换到的 HttpOnly + SameSite=None; Secure Cookie（跨站 iframe 的
 *     脚本、静态资源与 API 请求都会携带；服务只监听本机，入口令牌仍然必需）
 *   - 测试/宿主内部可用的 Authorization: Bearer（浏览器页面不用）
 */
function admitDesignerRequest(req, url, auth) {
  if (!isLoopbackHost(req)) {
    return { ok: false, status: 403, code: 'HOST_NOT_ALLOWED', message: 'the designer only accepts loopback Host headers' };
  }
  const queryToken = url.searchParams.get(DESIGNER_AUTH_PARAM);
  const bearer = /^Bearer\s+(.+)$/i.exec(requestHeader(req, 'authorization') || '')?.[1]?.trim();
  const cookie = cookieValue(requestHeader(req, 'cookie'), auth.cookieName);
  if (!sameSecret(queryToken, auth.token) && !sameSecret(bearer, auth.token) && !sameSecret(cookie, auth.token)) {
    return { ok: false, status: 401, code: 'UNAUTHORIZED', message: 'open the designer through DSH or the URL printed by the CLI' };
  }
  return { ok: true, setCookie: !sameSecret(cookie, auth.token) };
}

function createHandler(auth) {
  return async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');

    if (auth) {
      const admitted = admitDesignerRequest(req, url, auth);
      if (!admitted.ok) return fail(res, admitted.status, admitted.code, admitted.message);
      if (admitted.setCookie) {
        res.setHeader('Set-Cookie', [
          `${auth.cookieName}=${auth.token}`,
          'Path=/',
          'HttpOnly',
          'SameSite=Lax',
        ].join('; '));
      }
    }

    const ws = workspaceOrDefault(url.searchParams.get('ws'));

    if (url.pathname.startsWith('/api/') && isCrossSiteWrite(req)) {
      return fail(res, 403, 'CROSS_SITE', 'cross-site write requests are not allowed');
    }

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
          convert: typeof state.convertResources === 'function',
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

      // 面板里的「新建工程」：在用户选定的目录下建一个新文件夹，写入工程骨架。
      // 只建不存在的文件夹，从不覆盖已有内容；文件只能落在工程骨架的白名单里。
      // 和 /api/browse 一样在 ws 守卫之前：新建时还没有工程。
      if (url.pathname === '/api/create-project' && req.method === 'POST') {
        const body = JSON.parse((await readBody(req)) || '{}');
        const created = createProject(body);
        if (!created.ok) return fail(res, created.status, created.code, created.message);
        workspaceCache.delete(created.path);
        return json(res, 200, { ok: true, path: created.path, written: created.written });
      }

      // 启动页「最近工程」：问哪些记录过的工程目录还在（含 project.json），已被删的由页面移出列表。
      // 不走 workspaceOf 的缓存，每次直接查磁盘。和 /api/browse 一样在 ws 守卫之前。
      if (url.pathname === '/api/check-projects' && req.method === 'POST') {
        const body = JSON.parse((await readBody(req)) || '{}');
        const paths = Array.isArray(body.paths) ? body.paths.filter(item => typeof item === 'string' && item !== '') : [];
        const missing = paths.filter(item => {
          try {
            return !fs.existsSync(path.join(path.resolve(item), 'project.json'));
          } catch {
            return true;
          }
        });
        return json(res, 200, { ok: true, missing });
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

      // 面板里的「转换资源」：宿主跑无头引擎把 assets/ 转进 build/ 并打包 romfs，
      // 不生成代码、不编译（同 VS Code 扩展的 Convert Resource）。同步返回结果。
      if (url.pathname === '/api/convert' && req.method === 'POST') {
        if (typeof state.convertResources !== 'function') {
          return fail(res, 501, 'NO_CONVERTER', 'this host does not provide resource conversion');
        }
        const converted = await state.convertResources(ws);
        return json(res, converted && converted.ok ? 200 : 500, converted);
      }

      // 面板工具栏的「清理」：普通清理 / 深度清理（同 VS Code 扩展的 Clean / Deep Clean）
      if (url.pathname === '/api/clean' && req.method === 'POST') {
        if (typeof state.cleanProject !== 'function') {
          return fail(res, 501, 'NO_CLEANER', 'this host does not provide cleaning');
        }
        const body = JSON.parse((await readBody(req)) || '{}');
        const cleaned = await state.cleanProject(ws, { deep: body.deep === true });
        return json(res, cleaned && cleaned.ok ? 200 : 500, cleaned);
      }

      // 方案（variants）：工程快照的保存、列表、采用、删除。快照存在 <ws>/.honeygui/variants 下
      if (url.pathname === '/api/variants' && req.method === 'GET') {
        // 以前留下的同名同内容重复方案（例如多个「原版」），每个工程第一次列出时合并一次
        if (!dedupedWorkspaces.has(ws)) {
          dedupedWorkspaces.add(ws);
          try { dedupeVariants(ws); } catch { /* 合并失败不影响列出 */ }
        }
        return json(res, 200, { ok: true, variants: listVariants(ws), compare: readCompare(ws) });
      }

      // 对比：开始（记下起点）、预览某个方案、用这一版、放弃（回到起点）
      if (url.pathname.startsWith('/api/variants/compare/') && req.method === 'POST') {
        const action = url.pathname.slice('/api/variants/compare/'.length);
        const body = JSON.parse((await readBody(req)) || '{}');
        // 预览 / 放弃会改写工程、重载设计器：重载后页面不记得有仿真在跑，停止按钮跟着没了，
        // 窗口却还开着、显示的是旧设计。所以改写前先把这个工程的仿真窗口关掉
        if (action === 'preview' || action === 'cancel') stopHostedSimulation(ws);
        let result;
        try {
          if (action === 'start') result = startCompare(ws);
          else if (action === 'preview') result = previewVariant(ws, String(body.id || ''));
          else if (action === 'keep') result = keepCompare(ws);
          else if (action === 'cancel') result = cancelCompare(ws);
          else return fail(res, 404, 'UNKNOWN_ENDPOINT', url.pathname);
        } catch (error) {
          return fail(res, 500, 'COMPARE_FAILED', error instanceof Error ? error.message : String(error));
        }
        if (!result.ok) return fail(res, result.code === 'VARIANT_NOT_FOUND' ? 404 : 409, result.code, result.message);
        return json(res, 200, result);
      }

      if (url.pathname === '/api/variants' && req.method === 'POST') {
        const body = JSON.parse((await readBody(req)) || '{}');
        try {
          const variant = saveVariant(ws, {
            name: body.name,
            note: body.note,
            source: body.source,
            basedOn: body.basedOn,
          });
          return json(res, 200, { ok: true, variant });
        } catch (error) {
          return fail(res, 500, 'SAVE_FAILED', error instanceof Error ? error.message : String(error));
        }
      }

      if (url.pathname === '/api/variants/apply' && req.method === 'POST') {
        const body = JSON.parse((await readBody(req)) || '{}');
        stopHostedSimulation(ws);
        try {
          const result = applyVariant(ws, String(body.id || ''), { backup: body.backup !== false });
          if (!result.ok) {
            return fail(res, result.code === 'VARIANT_NOT_FOUND' ? 404 : 409, result.code, result.message);
          }
          return json(res, 200, result);
        } catch (error) {
          return fail(res, 500, 'APPLY_FAILED', error instanceof Error ? error.message : String(error));
        }
      }

      if (url.pathname === '/api/variants/delete' && req.method === 'POST') {
        const body = JSON.parse((await readBody(req)) || '{}');
        const result = deleteVariant(ws, String(body.id || ''));
        if (!result.ok) {
          return fail(res, result.code === 'VARIANT_NOT_FOUND' ? 404 : 409, result.code, result.message);
        }
        return json(res, 200, result);
      }

      if (url.pathname === '/api/variants/clean' && req.method === 'POST') {
        return json(res, 200, cleanAutoBackups(ws));
      }

      if (url.pathname === '/api/variants/hml' && req.method === 'GET') {
        const result = readVariantHml(ws, String(url.searchParams.get('id') || ''));
        if (!result.ok) {
          return fail(res, result.code === 'VARIANT_NOT_FOUND' ? 404 : 409, result.code, result.message);
        }
        return json(res, 200, result);
      }

      // 仿真视图（/sim-panel）：转发到仿真进程内的检查服务。同源页面调用，不开 CORS。
      if (url.pathname.startsWith('/api/sim/')) {
        if (!state.simInspect) {
          return fail(res, 501, 'NO_SIMULATOR', 'this host does not provide simulator inspection');
        }
        const action = url.pathname.slice('/api/sim/'.length);
        if (action === 'log' && req.method === 'GET') {
          const since = Number(url.searchParams.get('since') || 0);
          return json(res, 200, { ok: true, ...state.simInspect.log(ws, Number.isFinite(since) ? since : 0) });
        }
        if (!state.simInspect.running(ws)) {
          return fail(res, 409, 'SIM_NOT_RUNNING', 'the simulator is not running');
        }
        const routes = {
          'state:GET': '/state',
          'frame:GET': '/screenshot',
          'tap:POST': '/tap',
          'drag:POST': '/drag',
          'health:GET': '/health',
        };
        const target = routes[`${action}:${req.method}`];
        if (!target) return fail(res, 404, 'UNKNOWN_ENDPOINT', url.pathname);
        const query = new URLSearchParams();
        for (const key of ['id', 'depth', 'visibleOnly', 'rect']) {
          const value = url.searchParams.get(key);
          if (value !== null && value !== '') query.set(key, value);
        }
        const payload = req.method === 'POST' ? JSON.parse((await readBody(req)) || '{}') : undefined;
        let upstream;
        try {
          upstream = await state.simInspect.request(ws, req.method, `${target}${query.toString() ? `?${query}` : ''}`, payload);
        } catch (error) {
          return fail(res, 502, 'SIM_UNREACHABLE', error instanceof Error ? error.message : String(error));
        }
        const contentType = String(upstream.headers['content-type'] || 'application/json');
        const headers = { 'Content-Type': contentType, 'Cache-Control': 'no-store', 'Content-Length': upstream.body.length };
        if (upstream.headers['x-width']) headers['X-Width'] = String(upstream.headers['x-width']);
        if (upstream.headers['x-height']) headers['X-Height'] = String(upstream.headers['x-height']);
        res.writeHead(upstream.status || 502, headers);
        return res.end(upstream.body);
      }

      // 面板点「停止」：关掉仿真窗口（gui.exe）；还在编译时编完也不再启动
      if (url.pathname === '/api/simulate/stop' && req.method === 'POST') {
        if (!state.simulation || typeof state.simulation.stop !== 'function') {
          return fail(res, 501, 'NO_SIMULATOR', 'this host does not provide compilation');
        }
        return json(res, 200, state.simulation.stop(ws));
      }

      // 编译完成后再单独请求启动：面板点「停止」时不再调它，就不会有窗口冒出来
      if (url.pathname === '/api/simulate/launch' && req.method === 'POST') {
        if (!state.simulation || typeof state.simulation.launch !== 'function') {
          return fail(res, 501, 'NO_SIMULATOR', 'this host does not provide compilation');
        }
        const launched = await state.simulation.launch(ws);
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
      // 设计模式左栏的方案面板：和 /api/variants 同源，不依赖设计器构建产物
      if (url.pathname === '/variants-panel') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        if (req.method === 'HEAD') return res.end();
        return fs.createReadStream(VARIANTS_PANEL).pipe(res);
      }
      // 仿真视图：右侧栏「仿真」tab 加载它，画面 / 点击 / 日志 / 控件树都走 /api/sim/*
      if (url.pathname === '/sim-panel') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        if (req.method === 'HEAD') return res.end();
        return fs.createReadStream(SIM_PANEL).pipe(res);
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
 * @param {string} [options.dist] 静态站点目录（默认插件内 web/）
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
  if (typeof options.convertResources === 'function') {
    state.convertResources = options.convertResources;
  }
  if (typeof options.cleanProject === 'function') {
    state.cleanProject = options.cleanProject;
  }
  if (options.simInspect && typeof options.simInspect.request === 'function') {
    state.simInspect = options.simInspect;
  }
  const auth = options.auth === false ? null : createDesignerAuth();
  const server = http.createServer(createHandler(auth));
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
      /** 给宿主路由和单测拼授权 URL 用；不要把令牌写进日志或共享给外部。 */
      authToken: auth ? auth.token : undefined,
      /** 给入口 URL 加访问凭据；持有它就能访问这个设计服务实例。 */
      authorize: value => {
        const authorized = new URL(String(value), `http://127.0.0.1:${actual}/`);
        if (auth) authorized.searchParams.set(DESIGNER_AUTH_PARAM, auth.token);
        return authorized.toString();
      },
      workspace: state.workspace,
      openedWorkspaces: () => [...state.openedWorkspaces],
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
    const target = new URL(handle.url);
    target.searchParams.set('embed', '1');
    if (handle.workspace) target.searchParams.set('ws', handle.workspace);
    console.log(`open: ${handle.authorize(target)}`);
    console.log('keep this URL private: hg_auth is the access token for this designer instance');
  }).catch(error => {
    console.error(error);
    process.exit(1);
  });
}
