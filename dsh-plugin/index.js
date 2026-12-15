/**
 * HoneyGUI 浏览器设计器（DSH Host 半边）
 *
 * 两件事：
 * 1. 在本机 127.0.0.1 上起一个静态服务 + 工程文件 API，把 dist/web（设计器）挂出来；
 *    面板里打开的是 http://127.0.0.1:<port>/?embed=1&ws=<工程目录>。
 * 2. 注册 honeygui_validate / honeygui_codegen 两个工具：跑的是仓库打包出来的无头引擎
 *    （engine/generate.mjs），不需要打开面板，也不需要 VS Code。
 *
 * 页面和 API 同源，所以设计器直接读写本地工程目录，不需要 CORS。
 */
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ENGINE = path.join(HERE, 'engine', 'generate.mjs');
/** 编译用的仿真工具链（win32_sim 脚手架、引擎头文件与预编译库），随包分发 */
const LIB_SIM = path.join(HERE, 'lib', 'sim');
/** 编译要在 PATH 上找到的工具；缺失时给出可执行的安装提示 */
const BUILD_TOOLS = ['scons', 'gcc'];

/** 目录是不是 HoneyGUI 工程 */
function isProject(dir) {
  return typeof dir === 'string' && dir !== '' && fs.existsSync(path.join(dir, 'project.json'));
}

/**
 * 解析要打开的工程目录（纯函数，便于单测）。
 *
 * 优先级：当前会话的工作目录（它本身就是 HoneyGUI 工程时）→ 插件配置 → 任一
 * 已注册工作区里的 HoneyGUI 工程。这样用户把工程目录当 DSH 工作区打开时不用改配置，
 * 而配置里的默认工程仍然是兜底。
 *
 * @param {{ sessionId?: string, configured?: string, workspaces?: Array<{ path: string, getSessionHeaders?: () => Array<{ id: string, cwd?: string }> }> }} input
 */
export function resolveWorkspace({ sessionId, configured, workspaces = [] } = {}) {
  if (sessionId) {
    for (const workspace of workspaces) {
      let headers = [];
      try {
        headers = workspace.getSessionHeaders ? workspace.getSessionHeaders() : [];
      } catch {
        headers = [];
      }
      const header = headers.find(entry => entry.id === sessionId);
      if (header && isProject(header.cwd)) {
        return { path: header.cwd, source: 'session' };
      }
      if (isProject(workspace.path)) {
        return { path: workspace.path, source: 'workspace' };
      }
    }
  }
  if (configured) {
    return { path: configured, source: 'config' };
  }
  const discovered = workspaces.map(workspace => workspace.path).find(isProject);
  return discovered ? { path: discovered, source: 'workspace' } : undefined;
}

/** 设计器静态站点：插件自带（web/）优先，其次仓库构建产物 dist/web */
function resolveDist(config) {
  const candidates = [
    config.distDir ? String(config.distDir) : undefined,
    process.env.HONEYGUI_DIST,
    path.join(HERE, 'web'),
    path.resolve(HERE, '..', '..', 'dist', 'web'),
  ].filter(Boolean);
  return candidates.find(dir => fs.existsSync(path.join(dir, 'index.html')));
}

/** 把引擎报告压成工具结果：只带必要字段，避免把整份 JSON 塞进上下文 */
function summarizeValidation(report) {
  const files = Array.isArray(report?.validation?.files) ? report.validation.files : [];
  return {
    ok: report?.ok !== false,
    errors: Number(report?.validation?.errors ?? 0),
    warnings: Number(report?.validation?.warnings ?? 0),
    files: files
      .filter(file => (file?.errors?.length ?? 0) + (file?.warnings?.length ?? 0) > 0)
      .slice(0, 40)
      .map(file => ({
        file: file.file,
        errors: (file.errors ?? []).slice(0, 20).map(item => (item.componentId ? `[${item.componentId}] ${item.message}` : item.message)),
        warnings: (file.warnings ?? []).slice(0, 20).map(item => (item.componentId ? `[${item.componentId}] ${item.message}` : item.message)),
      })),
  };
}

export const inject = ['webServer', 'tools', 'workspaceRegistry'];

/**
 * @param ctx DSH Host 上下文
 * @param config 行配置：port / workspace / distDir
 */
export function apply(ctx, config = {}) {
  const port = Number(config.port ?? process.env.HONEYGUI_PORT ?? 39300);
  const dist = resolveDist(config);
  const configuredWorkspace = config.workspace ? path.resolve(String(config.workspace)) : undefined;
  const listWorkspaces = () => {
    try {
      return ctx.workspaceRegistry.list();
    } catch {
      return [];
    }
  };

  const handle = { ready: false };
  (async () => {
    // 每次激活都重新加载服务模块：改完 server.mjs 重载插件即可生效，
    // 不必重启 DSH（ESM 默认按 URL 缓存，加版本参数绕开）
    const moduleUrl = new URL('./server/server.mjs', import.meta.url);
    moduleUrl.searchParams.set('v', String(Date.now()));
    const { startDesignerServer } = await import(moduleUrl.href);
    return startDesignerServer({
      port,
      dist,
      workspace: configuredWorkspace,
      // 面板里的「完整仿真」走宿主：编译用本机 scons/gcc，成功后启动原生窗口
      simulation: { start: startSimulation, status: simulationStatus, launch: launchSimulation },
      // 面板里「打开本地文件夹」走宿主原生对话框（跨源 iframe 用不了浏览器 API）
      pickDirectory: pickProjectDirectory,
    });
  })()
    .then(started => {
      Object.assign(handle, started, { ready: true });
    })
    .catch(error => {
      console.warn(`[honeygui] designer server failed to start: ${error instanceof Error ? error.message : String(error)}`);
    });

  ctx.effect(() => () => {
    void handle.close?.();
  }, 'honeygui: designer server');

  // 侧栏按钮要打开的地址；由 Host 决定端口和默认工程，Client 只负责打开
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/plugins/honeygui/url',
    auth: 'anonymous',
    handler(_req, res) {
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      if (!handle.ready) {
        res.statusCode = 503;
        res.end(JSON.stringify({ ok: false, error: 'designer server is starting' }));
        return;
      }
      const sessionId = new URL(_req.url || '/', 'http://127.0.0.1').searchParams.get('session') || undefined;
      const resolved = resolveWorkspace({ sessionId, configured: configuredWorkspace, workspaces: listWorkspaces() });
      const query = new URLSearchParams({ embed: '1' });
      if (resolved) {
        query.set('ws', resolved.path);
      }
      res.end(JSON.stringify({
        ok: true,
        url: `${handle.url}?${query.toString()}`,
        workspace: resolved ? resolved.path : null,
        source: resolved ? resolved.source : 'none',
      }));
    },
  }), 'honeygui: open-url route');

  /** 工程目录：工具参数优先，其次行配置 */
  function projectOf(requested) {
    const resolved = resolveWorkspace({ configured: configuredWorkspace, workspaces: listWorkspaces() });
    const dir = requested ? path.resolve(String(requested)) : resolved ? resolved.path : undefined;
    if (!dir) {
      throw new Error('没有指定工程目录：传参 project，或在插件配置里设置 workspace，或把工程目录作为 DSH 工作区打开');
    }
    if (!fs.existsSync(path.join(dir, 'project.json'))) {
      throw new Error(`${dir} 下没有 project.json，不是 HoneyGUI 工程目录`);
    }
    return dir;
  }

  /** 跑无头引擎，读回它输出的 JSON 报告 */
  function runEngine(dir, flags, timeoutMs = 180000) {
    return new Promise((resolve, reject) => {
      execFile(
        process.execPath,
        [ENGINE, dir, '--json', ...flags],
        {
          // 桌面版宿主进程是 Electron：带这个变量才会按 Node 运行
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

  const text = value => [{ type: 'text', text: value }];

  ctx.effect(() => ctx.tools.register({
    name: 'honeygui_validate',
    description:
      'Validate every HML file in a HoneyGUI project: structure, target-engine support, referenced images and fonts, '
      + 'touch-target size, out-of-view and covered click targets. Read-only; returns per-file errors and warnings.',
    parameters: {
      type: 'object',
      properties: {
        project: {
          type: 'string',
          description: 'Absolute project directory containing project.json. Defaults to the plugin workspace.',
        },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          errors: { type: 'number' },
          warnings: { type: 'number' },
          files: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                file: { type: 'string' },
                errors: { type: 'array', items: { type: 'string' } },
                warnings: { type: 'array', items: { type: 'string' } },
              },
              additionalProperties: false,
            },
          },
        },
        additionalProperties: false,
      },
      render(_args, value) {
        const result = value && typeof value === 'object' ? value : { errors: 0, warnings: 0, files: [] };
        if (result.errors === 0 && result.warnings === 0) {
          return text('HoneyGUI: 所有 HML 通过校验，没有错误或警告。');
        }
        const lines = [`HoneyGUI: ${result.errors} 个错误，${result.warnings} 个警告`];
        for (const file of result.files) {
          lines.push(`- ${file.file}`);
          for (const error of file.errors) lines.push(`    E ${error}`);
          for (const warning of file.warnings) lines.push(`    W ${warning}`);
        }
        return text(lines.join('\n'));
      },
    },
    timeoutMs: 120000,
    async execute(args) {
      const dir = projectOf(args?.project);
      const report = await runEngine(dir, ['--no-code', '--no-romfs']);
      return summarizeValidation(report);
    },
  }), 'honeygui: validate tool');

  ctx.effect(() => ctx.tools.register({
    name: 'honeygui_codegen',
    description:
      'Generate the C sources for a HoneyGUI project from its HML files (same generator as the designer\'s Generate Code). '
      + 'Writes src/ in the project directory and returns the file count plus any project-level issues.',
    parameters: {
      type: 'object',
      properties: {
        project: {
          type: 'string',
          description: 'Absolute project directory containing project.json. Defaults to the plugin workspace.',
        },
        assets: {
          type: 'boolean',
          description: 'Also convert assets/ and pack romfs into build/ (same as the VS Code extension). Defaults to true; '
            + 'set false for code only, which is faster and leaves build/ untouched.',
        },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          files: { type: 'number' },
          durationMs: { type: 'number' },
          issues: { type: 'array', items: { type: 'string' } },
        },
        additionalProperties: false,
      },
      render(_args, value) {
        const issues = value?.issues ?? [];
        const head = `HoneyGUI: 生成 ${value?.files ?? 0} 个文件（${value?.durationMs ?? 0} ms）`;
        return text(issues.length === 0 ? head : `${head}\n- 工程问题：\n  ${issues.slice(0, 10).join('\n  ')}`);
      },
    },
    timeoutMs: 180000,
    async execute(args) {
      const dir = projectOf(args?.project);
      // 默认与 VS Code 扩展一致：生成代码之后再转资源、打包 romfs；assets:false 只要代码
      const flags = args?.assets === false ? ['--no-romfs'] : [];
      const report = await runEngine(dir, flags);
      const codegen = report?.codegen ?? {};
      return {
        ok: report?.ok !== false && codegen.success !== false,
        files: Number(codegen.files ?? 0),
        durationMs: Number(codegen.durationMs ?? 0),
        issues: (codegen.issues ?? []).slice(0, 20).map(issue => `${issue.file}: ${issue.message}`),
      };
    },
  }), 'honeygui: codegen tool');

  /** 逐个探测编译依赖，返回缺失的工具名（空数组表示都就绪） */
  function missingBuildTools() {
    const probe = name => new Promise(resolve => {
      execFile(name, ['--version'], { windowsHide: true, timeout: 15000 }, error => resolve(!error));
    });
    return Promise.all(BUILD_TOOLS.map(name => probe(name).then(ok => (ok ? null : name))))
      .then(results => results.filter(Boolean));
  }

  /** 每个工程的编译/仿真任务状态，面板轮询 /api/simulate/status 读它 */
  const simulationJobs = new Map();

  function simulationStatus(dir) {
    const job = simulationJobs.get(dir);
    return job ? { ok: true, ...job } : { ok: true, state: 'idle' };
  }

  /**
   * 面板里「打开本地文件夹」：用 DSH 的 directoryPicker 服务弹系统原生对话框。
   *
   * 为什么不能像网页版那样调浏览器的 showDirectoryPicker：面板里的设计器是**跨源 iframe**
   * （DSH 在 58063，设计器在 39300+），Chrome 明确禁止在跨源子框架里弹文件选择器；就算能弹，
   * 浏览器给的是 FileSystemDirectoryHandle，拿不到宿主需要的绝对路径。所以由宿主编译器侧来选。
   */
  async function pickProjectDirectory() {
    let picker;
    try {
      picker = ctx.get('directoryPicker');
    } catch {
      picker = undefined;
    }
    if (!picker) {
      return { ok: false, error: '宿主没有提供目录选择能力（directoryPicker 未挂载）' };
    }
    if (typeof picker.capability !== 'function') {
      return { ok: false, error: '宿主的目录选择器接口不可用' };
    }
    const capability = picker.capability();
    if (!capability || capability.kind !== 'native') {
      return { ok: false, error: '当前目录选择器不是原生对话框，无法返回真实路径' };
    }
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 180000);
      const picked = await capability.pick(controller.signal);
      clearTimeout(timer);
      if (!picked) {
        return { ok: false, error: '已取消选择' };
      }
      const resolved = path.resolve(String(picked));
      if (!isProject(resolved)) {
        return { ok: false, error: `${resolved} 下没有 project.json，不是 HoneyGUI 工程目录` };
      }
      return { ok: true, path: resolved };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  /**
   * 面板「完整仿真」：用本机工具链编译，成功后启动原生仿真窗口（SDL）。
   * 等价于 VS Code 扩展里的构建 + 仿真；区别只是窗口开在桌面上，不嵌进面板。
   */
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
          job.error = `本机缺少 ${missing.join('、')}：`
            + missing.map(name => (name === 'scons' ? 'pip install scons' : '装 MinGW-w64 8.1.0 posix-sjlj 并加入 PATH')).join('；');
          return;
        }
        const report = await runEngine(dir, ['--build', '--lib-sim', LIB_SIM], 900000);
        const build = report?.build ?? {};
        job.errors = Number(build.errors ?? 0);
        job.warnings = Number(build.warnings ?? 0);
        job.executable = String(build.executable ?? '');
        job.diagnostics = (build.diagnostics ?? [])
          .filter(item => item.severity === 'error')
          .slice(0, 10)
          .map(item => ({ file: String(item.file ?? ''), line: Number(item.line ?? 0), message: String(item.message ?? '') }));
        if (build.ok !== true) {
          job.state = 'failed';
          job.error = build.error ? String(build.error) : `编译失败：${job.errors} 个错误`;
          return;
        }
        job.state = 'built';
      } catch (error) {
        job.state = 'failed';
        job.error = error instanceof Error ? error.message : String(error);
      } finally {
        job.finishedAt = Date.now();
      }
    })();

    return { ok: true, state: 'building', startedAt: job.startedAt };
  }

  /**
   * 启动已编译好的仿真窗口。拆成两步是为了让"取消"真的有效：
   * 面板停止时不再调这里，就不会有窗口冒出来。
   */
  function launchSimulation(dir) {
    const job = simulationJobs.get(dir);
    if (!job || job.state !== 'built' || !job.executable) {
      return { ok: false, error: '还没有可启动的产物，先编译' };
    }
    const exePath = path.join(dir, job.executable);
    if (!fs.existsSync(exePath)) {
      return { ok: false, error: `找不到产物 ${exePath}` };
    }
    // 原生窗口：detached + stdio ignore，关掉插件后窗口仍可继续
    const child = spawn(exePath, [], {
      cwd: path.dirname(exePath),
      detached: true,
      stdio: 'ignore',
    });
    child.unref();
    job.state = 'running';
    job.pid = child.pid ?? null;
    return { ok: true, state: 'running', pid: job.pid, executable: job.executable };
  }

  ctx.effect(() => ctx.tools.register({
    name: 'honeygui_build',
    description:
      'Compile a HoneyGUI project with the local toolchain (SCons + gcc/g++), the same build the VS Code extension runs '
      + 'before its simulation: generate C, convert assets into build/, then link the simulator executable. Both scons and '
      + 'gcc must be on PATH; the result reports missing tools instead of failing obscurely. Diagnostics are parsed from '
      + 'the compiler output with the same parser the extension uses.',
    parameters: {
      type: 'object',
      properties: {
        project: {
          type: 'string',
          description: 'Absolute project directory containing project.json. Defaults to the plugin workspace.',
        },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          errors: { type: 'number' },
          warnings: { type: 'number' },
          durationMs: { type: 'number' },
          executable: { type: 'string' },
          diagnostics: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                file: { type: 'string' },
                line: { type: 'number' },
                severity: { type: 'string' },
                message: { type: 'string' },
              },
              additionalProperties: false,
            },
          },
          hint: { type: 'string' },
        },
        additionalProperties: false,
      },
      render(_args, value) {
        if (value?.hint) {
          return text(`HoneyGUI: 没法编译——${value.hint}`);
        }
        const head = value?.ok
          ? `HoneyGUI: 编译成功（${value.errors ?? 0} 错误 / ${value.warnings ?? 0} 警告，${value.durationMs ?? 0} ms）`
          : `HoneyGUI: 编译失败（${value?.errors ?? 0} 错误 / ${value?.warnings ?? 0} 警告）`;
        const lines = [head];
        if (value?.executable) {
          lines.push(`- 产物：${value.executable}`);
        }
        const problems = (value?.diagnostics ?? []).filter(item => item.severity !== 'note');
        for (const item of problems.slice(0, 12)) {
          lines.push(`- ${item.severity === 'error' ? 'E' : 'W'} ${item.file || '(未知文件)'}:${item.line ?? 0} ${item.message}`);
        }
        if (problems.length > 12) {
          lines.push(`- …… 其余 ${problems.length - 12} 条略`);
        }
        return text(lines.join('\n'));
      },
    },
    timeoutMs: 900000,
    async execute(args) {
      const dir = projectOf(args?.project);
      if (!handle.ready) {
        throw new Error('设计服务还在启动，稍后重试');
      }
      if (!fs.existsSync(LIB_SIM)) {
        return { ok: false, errors: 0, warnings: 0, durationMs: 0, executable: '', diagnostics: [], hint: `包里缺少仿真工具链目录 ${LIB_SIM}（重新 npm run build:dsh-plugin）` };
      }
      const missing = await missingBuildTools();
      if (missing.length > 0) {
        const hints = {
          scons: 'pip install scons',
          gcc: process.platform === 'win32' ? '装 MinGW-w64 8.1.0（posix-sjlj）并把 bin 加入 PATH' : 'apt install build-essential',
        };
        return {
          ok: false, errors: 0, warnings: 0, durationMs: 0, executable: '', diagnostics: [],
          hint: `本机缺少 ${missing.join('、')}：${missing.map(name => hints[name] ?? name).join('；')}`,
        };
      }
      const report = await runEngine(dir, ['--build', '--lib-sim', LIB_SIM], 900000);
      const build = report?.build ?? {};
      return {
        ok: build.ok === true,
        errors: Number(build.errors ?? 0),
        warnings: Number(build.warnings ?? 0),
        durationMs: Number(build.durationMs ?? 0),
        executable: String(build.executable ?? ''),
        diagnostics: (build.diagnostics ?? []).slice(0, 40).map(item => ({
          file: String(item.file ?? ''),
          line: Number(item.line ?? 0),
          severity: String(item.severity ?? 'error'),
          message: String(item.message ?? ''),
        })),
        hint: build.error ? String(build.error) : '',
      };
    },
  }), 'honeygui: build tool');

  ctx.effect(() => ctx.tools.register({
    name: 'honeygui_selection',
    description:
      'Read the live selection in the HoneyDesigner panel: the open HML file, every selected component with its type, '
      + 'name, parent and on-canvas geometry, and whether the project has unsaved changes. The snapshot comes from the '
      + 'designer’s in-memory state, so it includes edits that are not saved yet. Returns available=false when the panel '
      + 'has not reported anything (panel closed, or nothing clicked since it opened).',
    parameters: {
      type: 'object',
      properties: {
        project: {
          type: 'string',
          description: 'Absolute project directory containing project.json. Defaults to the plugin workspace.',
        },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          available: { type: 'boolean' },
          project: { type: 'string' },
          file: { type: 'string' },
          page: {
            type: 'object',
            properties: {
              // 空串表示「没有页面 / 不是入口页」：工具 schema 不接受 null 类型数组
              viewId: { type: 'string' },
              entry: { type: 'boolean' },
            },
            additionalProperties: false,
          },
          selected: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                name: { type: 'string' },
                type: { type: 'string' },
                // 顶层控件的父级是空串
                parent: { type: 'string' },
                x: { type: 'number' },
                y: { type: 'number' },
                width: { type: 'number' },
                height: { type: 'number' },
              },
              additionalProperties: false,
            },
          },
          dirty: { type: 'boolean' },
          ageMs: { type: 'number' },
        },
        additionalProperties: false,
      },
      render(_args, value) {
        if (!value?.available) {
          return text('HoneyGUI: 还没拿到选区——面板没打开，或打开后还没点选任何控件。');
        }
        const selected = value.selected ?? [];
        if (selected.length === 0) {
          return text(`HoneyGUI: 当前没有选中控件（文件 ${value.file || '未知'}${value.dirty ? '，有未保存改动' : ''}）。`);
        }
        const lines = [
          `HoneyGUI: 选中 ${selected.length} 个控件（文件 ${value.file || '未知'}${value.dirty ? '，有未保存改动' : ''}）`,
        ];
        for (const item of selected) {
          lines.push(`- ${item.id} · ${item.type}${item.name && item.name !== item.id ? ` · ${item.name}` : ''}`
            + ` @ (${item.x},${item.y}) ${item.width}×${item.height}`
            + `${item.parent ? ` · 父级 ${item.parent}` : ''}`);
        }
        if (typeof value.ageMs === 'number' && value.ageMs > 30000) {
          lines.push(`（注意：这份选区是 ${Math.round(value.ageMs / 1000)} 秒前的，面板可能已经变化）`);
        }
        return text(lines.join('\n'));
      },
    },
    timeoutMs: 15000,
    async execute(args) {
      // 工程参数是可选的：不传就回退到"最近一次上报的选区"，用户不必报路径
      let dir;
      try {
        dir = projectOf(args?.project);
      } catch {
        dir = undefined;
      }
      if (!handle.ready) {
        throw new Error('设计服务还在启动，稍后重试');
      }
      let snapshot = dir && typeof handle.readSelection === 'function' ? handle.readSelection(dir) : undefined;
      if (!snapshot && typeof handle.readLatestSelection === 'function') {
        const latest = handle.readLatestSelection();
        if (latest) {
          dir = latest.ws;
          snapshot = latest.snapshot;
        }
      }
      if (!snapshot) {
        return { available: false, project: dir ?? '' };
      }
      const capturedAt = Number(snapshot.capturedAt ?? snapshot.receivedAt ?? 0);
      return {
        available: true,
        project: String(dir ?? snapshot.workspace ?? ''),
        file: String(snapshot.file?.relativePath ?? ''),
        page: {
          viewId: snapshot.page?.viewId ?? '',
          entry: snapshot.page?.entry === true,
        },
        selected: (snapshot.selection?.components ?? []).map(item => ({
          id: String(item.id ?? ''),
          name: String(item.name ?? ''),
          type: String(item.type ?? ''),
          parent: item.parent ?? '',
          x: Number(item.position?.x ?? 0),
          y: Number(item.position?.y ?? 0),
          width: Number(item.position?.width ?? 0),
          height: Number(item.position?.height ?? 0),
        })),
        dirty: snapshot.dirty === true,
        ageMs: capturedAt > 0 ? Math.max(0, Date.now() - capturedAt) : 0,
      };
    },
  }), 'honeygui: selection tool');
}
