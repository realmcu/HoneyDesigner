#!/usr/bin/env node
/**
 * `honeydesigner web`：启动本地 Web 版 HoneyDesigner。
 *
 * 本机 Node 服务既托管 web/ 前端，也提供工程文件 API 和本地编译能力：
 * - 快速预览使用浏览器内预编译引擎（web/sim/engine）
 * - 完整仿真由宿主机调用 scons + gcc/g++，使用包内的 lib/sim 脚手架与头文件
 * - 不打包 100MB+ 的浏览器 WASM 编译器
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { startDesignerServer } from './honeydesigner-web-server.mjs';
import { createWebHost } from './honeydesigner-web-host.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PACKAGE_ROOT = path.resolve(HERE, '..');
const DEFAULT_PORT = 39300;

function printHelp() {
  console.log(`用法: honeydesigner web [选项]

启动本地 Web 版 HoneyDesigner（默认 http://127.0.0.1:39300/）。
完整仿真使用本机 scons + gcc/g++ 编译并启动原生仿真窗口；快速预览使用浏览器引擎。

  --workspace, --ws <目录>  打开指定 HoneyGUI 工程目录；当前目录含 project.json 时自动打开
  --port <端口>             监听端口，默认 ${DEFAULT_PORT}；端口被占用时自动顺延
  --open                    启动后用系统默认浏览器打开
  -h, --help                显示帮助`);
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
      const raw = arg.slice('--port='.length);
      const value = Number(raw);
      if (!Number.isInteger(value) || value < 0 || value > 65535) {
        console.error(`honeydesigner web: 无效端口：${raw}`);
        process.exit(1);
      }
      options.port = value;
      continue;
    }
    if (arg === '--workspace' || arg === '--ws') {
      options.workspace = args[++i];
      if (!options.workspace) {
        console.error(`honeydesigner web: ${arg} 缺少工程目录`);
        process.exit(1);
      }
      continue;
    }
    if (arg.startsWith('--workspace=') || arg.startsWith('--ws=')) {
      options.workspace = arg.slice(arg.indexOf('=') + 1);
      continue;
    }
    console.error(`honeydesigner web: 不认识的参数：${arg}`);
    process.exit(1);
  }
  return options;
}

function findWebDist() {
  const candidates = [
    path.join(PACKAGE_ROOT, 'web'),
    path.join(PACKAGE_ROOT, 'dist', 'web'),
  ];
  return candidates.find(dir => fs.existsSync(path.join(dir, 'index.html')));
}

function findEngine() {
  const candidates = [
    path.join(PACKAGE_ROOT, 'generate.mjs'),
    path.join(PACKAGE_ROOT, 'dist', 'generate-tool', 'generate.mjs'),
  ];
  return candidates.find(file => fs.existsSync(file));
}

function openBrowser(url) {
  const command = process.platform === 'win32' ? 'cmd' : process.platform === 'darwin' ? 'open' : 'xdg-open';
  const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
  try {
    spawn(command, args, { stdio: 'ignore', detached: true }).unref();
  } catch {
    // 打开浏览器失败不影响服务；用户可手动复制打印的地址
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const webDist = findWebDist();
  if (!webDist) {
    console.error('honeydesigner web: 缺少 Web 设计器文件（web/index.html）');
    console.error('如果从源码运行，请先在仓库根执行：npm run build:web && node scripts/prepare-web-sim.js --preview-only && node packages/honeydesigner/sync.js');
    process.exit(1);
  }
  const enginePath = findEngine();
  if (!enginePath) {
    console.error('honeydesigner web: 缺少无头生成器 generate.mjs');
    process.exit(1);
  }
  const libSimPath = path.join(PACKAGE_ROOT, 'lib', 'sim');
  if (!fs.existsSync(path.join(libSimPath, 'win32_sim'))) {
    console.error(`honeydesigner web: 缺少仿真编译工具链：${libSimPath}`);
    process.exit(1);
  }

  let workspace = options.workspace;
  if (!workspace) {
    const cwd = process.cwd();
    if (fs.existsSync(path.join(cwd, 'project.json'))) {
      workspace = cwd;
    }
  }
  if (workspace) {
    workspace = path.resolve(workspace);
    if (!fs.existsSync(path.join(workspace, 'project.json'))) {
      console.error(`honeydesigner web: ${workspace} 下没有 project.json，不是 HoneyGUI 工程目录`);
      process.exit(1);
    }
  }

  const host = createWebHost({ enginePath, libSimPath });
  let handle;
  try {
    handle = await startDesignerServer({
      port: options.port,
      dist: webDist,
      workspace,
      auth: false,
      simulation: host.simulation,
      convertResources: host.convertResources,
      cleanProject: host.cleanProject,
    });
  } catch (error) {
    console.error(`honeydesigner web: 启动失败：${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }

  const target = new URL(handle.url);
  target.searchParams.set('embed', '1');
  if (handle.workspace) {
    target.searchParams.set('ws', handle.workspace);
  }
  const url = target.toString();
  console.log(`HoneyDesigner Web: ${url}`);
  console.log(`Serving: ${webDist}`);
  if (handle.workspace) {
    console.log(`Workspace: ${handle.workspace}`);
  } else {
    console.log('未指定工程，可在页面中选择本地 HoneyGUI 工程目录。');
  }
  console.log('完整仿真使用本机 scons + gcc/g++；按 Ctrl+C 停止服务。');
  if (options.open) {
    openBrowser(url);
  }

  let closing = false;
  const shutdown = () => {
    if (closing) {
      return;
    }
    closing = true;
    Promise.resolve(handle.close()).finally(() => process.exit(0));
    setTimeout(() => process.exit(1), 1000).unref();
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

void main();
