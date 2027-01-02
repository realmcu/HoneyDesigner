/**
 * `honeydesigner web` 的本机宿主能力：
 * - 用包里的无头生成器转换资源 / 编译（本机 scons + gcc/g++）
 * - 启动和停止原生仿真窗口
 * - 清理生成物
 *
 * 浏览器只负责设计和交互；完整仿真与资源转换都在 Node 宿主里执行，
 * 不再需要把浏览器 WASM 编译器打进 npm 包。
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';

const BUILD_TOOLS = ['scons', 'gcc', 'g++'];

function isProject(dir) {
  return typeof dir === 'string' && dir !== '' && fs.existsSync(path.join(dir, 'project.json'));
}

function runEngine(enginePath, dir, args, timeoutMs = 900000) {
  return new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      [enginePath, dir, '--json', ...args],
      {
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
        maxBuffer: 64 * 1024 * 1024,
        timeout: timeoutMs,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        const text = String(stdout || '').trim();
        const line = text.split('\n').filter(Boolean).pop();
        if (line) {
          try {
            resolve(JSON.parse(line));
            return;
          } catch {
            // 落到下面的错误分支
          }
        }
        const detail = String(stderr || '').trim().split('\n').slice(-4).join(' / ');
        reject(new Error(error ? `${error.message}${detail ? `：${detail}` : ''}` : '引擎没有返回 JSON'));
      },
    );
  });
}

/** 编译前先把仿真脚手架补进 build/，避免引擎重建 build 时删掉刚转换的 romfs。 */
function ensureSimScaffold(dir, libSim) {
  const buildDir = path.join(dir, 'build');
  const source = path.join(libSim, 'win32_sim');
  if (!fs.existsSync(source) || fs.existsSync(path.join(buildDir, 'port'))) {
    return false;
  }
  fs.mkdirSync(buildDir, { recursive: true });
  fs.cpSync(source, buildDir, { recursive: true, force: false, errorOnExist: false });
  return true;
}

function findBuiltExecutable(dir) {
  const buildDir = path.join(dir, 'build');
  let entries;
  try {
    entries = fs.readdirSync(buildDir, { withFileTypes: true });
  } catch {
    return '';
  }
  const files = entries.filter(entry => entry.isFile()).map(entry => entry.name);
  const preferred = files.find(name => /\.(exe|elf)$/i.test(name)) || files.find(name => name === 'gui');
  if (preferred) {
    return path.posix.join('build', preferred);
  }
  if (process.platform !== 'win32') {
    const executable = files.find(name => {
      try {
        return (fs.statSync(path.join(buildDir, name)).mode & 0o111) !== 0;
      } catch {
        return false;
      }
    });
    if (executable) {
      return path.posix.join('build', executable);
    }
  }
  return '';
}

function missingBuildTools() {
  const probe = name => new Promise(resolve => {
    execFile(name, ['--version'], { windowsHide: true, timeout: 15000 }, error => resolve(!error));
  });
  return Promise.all(BUILD_TOOLS.map(name => probe(name).then(ok => (ok ? null : name))))
    .then(results => results.filter(Boolean));
}

function toolHints(missing) {
  return missing.map(name => {
    if (name === 'scons') {
      return 'scons：pip install scons';
    }
    if (process.platform === 'win32') {
      return `${name}：安装 MinGW-w64 8.1.0（posix-sjlj）并加入 PATH`;
    }
    return `${name}：apt install build-essential`;
  }).join('；');
}

export function createWebHost({ enginePath, libSimPath }) {
  const simulationJobs = new Map();
  const runningSimulators = new Map();
  const converting = new Set();

  function runBuild(dir) {
    ensureSimScaffold(dir, libSimPath);
    return runEngine(enginePath, dir, ['--build', '--lib-sim', libSimPath], 900000);
  }

  async function startSimulation(dir, options = {}) {
    const running = simulationJobs.get(dir);
    if (running && running.state === 'building') {
      return { ok: false, state: 'building', error: '这个工程已经有编译在进行' };
    }
    if (!isProject(dir)) {
      throw new Error(`${dir} 下没有 project.json，不是 HoneyGUI 工程目录`);
    }
    const job = {
      state: 'building',
      startedAt: Date.now(),
      launch: options.launch !== false,
    };
    simulationJobs.set(dir, job);

    void (async () => {
      try {
        const missing = await missingBuildTools();
        if (missing.length > 0) {
          job.state = 'failed';
          job.error = `本机缺少编译工具：${toolHints(missing)}`;
          return;
        }
        const report = await runBuild(dir);
        const build = report?.build ?? {};
        job.errors = Number(build.errors ?? 0);
        job.warnings = Number(build.warnings ?? 0);
        job.executable = String(build.executable || findBuiltExecutable(dir));
        job.diagnostics = (build.diagnostics ?? [])
          .filter(item => item.severity === 'error')
          .slice(0, 20)
          .map(item => ({ file: String(item.file ?? ''), line: Number(item.line ?? 0), message: String(item.message ?? '') }));
        if (build.ok !== true) {
          job.state = 'failed';
          job.error = build.error ? String(build.error) : `编译失败：${job.errors} 个错误`;
          return;
        }
        job.state = job.cancelled ? 'stopped' : 'built';
      } catch (error) {
        job.state = 'failed';
        job.error = error instanceof Error ? error.message : String(error);
      } finally {
        job.finishedAt = Date.now();
      }
    })();

    return { ok: true, state: 'building', startedAt: job.startedAt };
  }

  function simulationStatus(dir) {
    const job = simulationJobs.get(dir);
    return job ? { ok: true, ...job } : { ok: true, state: 'idle' };
  }

  function killSimulator(dir) {
    const pid = runningSimulators.get(dir);
    if (!pid) {
      return false;
    }
    runningSimulators.delete(dir);
    try {
      if (process.platform === 'win32') {
        spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => undefined);
      } else {
        process.kill(pid, 'SIGTERM');
      }
    } catch {
      // 已经退出
    }
    return true;
  }

  async function launchSimulation(dir) {
    const job = simulationJobs.get(dir);
    if (!job || job.state !== 'built' || !job.executable) {
      return { ok: false, error: '还没有可启动的产物，先编译' };
    }
    const exePath = path.join(dir, job.executable);
    if (!fs.existsSync(exePath)) {
      return { ok: false, error: `找不到产物 ${exePath}` };
    }
    killSimulator(dir);
    const child = spawn(exePath, [], {
      cwd: path.dirname(exePath),
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
      env: { ...process.env, SDL_STDIO_REDIRECT: '0' },
    });
    child.on('error', () => undefined);
    child.unref();
    job.state = 'running';
    job.pid = child.pid ?? null;
    if (child.pid) {
      runningSimulators.set(dir, child.pid);
    }
    child.on('exit', () => {
      if (runningSimulators.get(dir) === child.pid) {
        runningSimulators.delete(dir);
      }
      if (job.state === 'running') {
        job.state = 'exited';
      }
    });
    return { ok: true, state: 'running', pid: job.pid, executable: job.executable };
  }

  function stopSimulation(dir) {
    const job = simulationJobs.get(dir);
    if (job && job.state === 'building') {
      job.cancelled = true;
    }
    const stopped = killSimulator(dir);
    if (job && (job.state === 'running' || job.state === 'built')) {
      job.state = 'stopped';
    }
    return { ok: true, stopped };
  }

  async function convertResources(dir) {
    if (!isProject(dir)) {
      return { ok: false, error: `${dir} 下没有 project.json，不是 HoneyGUI 工程目录` };
    }
    if (converting.has(dir)) {
      return { ok: false, error: '这个工程已经在转换资源' };
    }
    converting.add(dir);
    try {
      const report = await runEngine(enginePath, dir, ['--no-code']);
      if (report?.ok === false) {
        return { ok: false, error: String(report.error ?? '资源转换失败') };
      }
      const assets = report?.assets ?? {};
      return {
        ok: true,
        artifacts: Array.isArray(assets.artifacts) ? assets.artifacts.length : 0,
        durationMs: Number(assets.durationMs ?? 0),
      };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    } finally {
      converting.delete(dir);
    }
  }

  function cleanProject(dir, options = {}) {
    if (!isProject(dir)) {
      return { ok: false, error: `${dir} 下没有 project.json，不是 HoneyGUI 工程目录` };
    }
    const deep = options.deep === true;
    stopSimulation(dir);
    const removed = [];
    const errors = [];
    const remove = (target, label) => {
      if (!fs.existsSync(target)) {
        return;
      }
      try {
        fs.rmSync(target, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
        removed.push(label);
      } catch (error) {
        errors.push(`${label}: ${error instanceof Error ? error.message : String(error)}`);
      }
    };
    remove(path.join(dir, 'build'), 'build');
    const srcDir = path.join(dir, 'src');
    if (deep) {
      let entryFile = 'HoneyGUIEntry.c';
      try {
        const config = JSON.parse(fs.readFileSync(path.join(dir, 'project.json'), 'utf8'));
        if (config && typeof config.name === 'string' && config.name) {
          entryFile = `${config.name}Entry.c`;
        }
      } catch {
        // 用默认入口文件名
      }
      const preserve = new Set(['user', 'callbacks', entryFile]);
      if (fs.existsSync(srcDir)) {
        for (const name of fs.readdirSync(srcDir)) {
          if (preserve.has(name)) {
            continue;
          }
          remove(path.join(srcDir, name), `src/${name}`);
        }
      }
    } else {
      remove(path.join(srcDir, 'ui'), 'src/ui');
    }
    if (errors.length > 0) {
      return { ok: false, error: `部分文件删除失败：${errors.join('；')}`, removed };
    }
    return { ok: true, removed };
  }

  return {
    simulation: {
      start: startSimulation,
      status: simulationStatus,
      launch: launchSimulation,
      stop: stopSimulation,
    },
    convertResources,
    cleanProject,
  };
}
