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
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ENGINE = path.join(HERE, 'engine', 'generate.mjs');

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
    return startDesignerServer({ port, dist, workspace: configuredWorkspace });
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
  function runEngine(dir, flags) {
    return new Promise((resolve, reject) => {
      execFile(
        process.execPath,
        [ENGINE, dir, '--json', ...flags],
        {
          // 桌面版宿主进程是 Electron：带这个变量才会按 Node 运行
          env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
          maxBuffer: 32 * 1024 * 1024,
          timeout: 180000,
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
      const report = await runEngine(dir, ['--no-romfs']);
      const codegen = report?.codegen ?? {};
      return {
        ok: report?.ok !== false && codegen.success !== false,
        files: Number(codegen.files ?? 0),
        durationMs: Number(codegen.durationMs ?? 0),
        issues: (codegen.issues ?? []).slice(0, 20).map(issue => `${issue.file}: ${issue.message}`),
      };
    },
  }), 'honeygui: codegen tool');
}
