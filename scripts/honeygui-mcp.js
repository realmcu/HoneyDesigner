#!/usr/bin/env node
/**
 * HoneyGUI Designer MCP 转发层。
 *
 * 把本机扩展的 HTTP API（默认 127.0.0.1:38912）包装成 MCP 工具，让支持 MCP 的
 * AI 客户端直接调用，不必自己拼 curl 和 JSON。
 *
 * 只做转发，不复制任何业务逻辑：校验、生成、编译的行为与 HTTP 端点完全一致。
 * 换句话说，这里能做什么取决于扩展那边已经有什么。
 *
 * 用法（在 AI 客户端的 MCP 配置里）：
 *
 *   {
 *     "mcpServers": {
 *       "honeygui": {
 *         "command": "node",
 *         "args": ["<扩展安装目录>/scripts/honeygui-mcp.js"]
 *       }
 *     }
 *   }
 *
 * 前置条件：VS Code 里装了 HoneyGUI Visual Designer 并且正在运行（/health 可通）。
 * 端口可用环境变量 HONEYGUI_API_PORT 覆盖。
 *
 * 零依赖：只用 Node 内置模块，不需要 npm install。stdout 是协议通道，
 * 任何调试信息一律走 stderr。
 */
'use strict';

const http = require('http');
const readline = require('readline');

const HOST = '127.0.0.1';
const PORT = Number(process.env.HONEYGUI_API_PORT || 38912);
/** 浏览器版会话桥的端口（scripts/honeygui-external-bridge.js） */
const BRIDGE_PORT = Number(process.env.HONEYGUI_BRIDGE_PORT || 38913);
const PROTOCOL_VERSION = '2024-11-05';
const SERVER_INFO = { name: 'honeygui-designer', version: '1.0.0' };

/**
 * 随 initialize 下发给客户端的使用说明，客户端（如 Claude Code）会放进模型的系统提示。
 *
 * 实测：没有这段时，用户问「现在选中了什么」，模型会把「选中」理解成编辑器里的文本选区，
 * 发现上下文里没有 ide_selection 就直接回答「你没传选区」，根本不会想到调工具。
 * 画布选区只能通过 get_current_selection 拿到，这一点必须明说。
 */
const SERVER_INSTRUCTIONS = [
    'HoneyGUI Designer is a visual editor: the user selects controls on a design canvas, not text in an editor.',
    'The canvas selection is NOT part of the IDE context. ide_selection / ide_opened_file never contain it,',
    'and an .hml file shown as "opened" says nothing about which control is selected.',
    '',
    'Call get_current_selection FIRST whenever the user refers to the current selection or to a control',
    'without naming it, in any language. Examples: "what is selected", "this", "this button", "move it up 4px",',
    '"make this bigger", "现在选中了什么", "我选中的", "这个", "这个控件", "把它往上移", "改成圆角".',
    'Do not ask the user to paste code or select text before calling it.',
    '',
    'The result gives the HML file (file.relativePath), page view id, and each selected control with id, type,',
    'parent and position. Edit that control in the HML file by its id. dirty=true means the canvas has unsaved',
    'changes, so the file on disk may still hold the old coordinates; tell the user to save rather than saving for them.',
    'An empty selection (ids: []) or NO_ACTIVE_DESIGNER / NOT_CONNECTED means nothing is selected right now:',
    'ask the user which control they mean instead of guessing.',
].join('\n');

/** 工具名 → 扩展的 HTTP 端点。转发层不定义行为，只定义命名。 */
const ROUTES = {
    validate_hml: '/api/validate-hml',
    get_diagnostics: '/api/diagnostics',
    get_current_selection: '/api/selection',
    generate_code: '/api/codegen',
    build: '/api/build',
    build_status: '/api/build/status',
    run_simulation: '/api/simulation/run',
    stop_simulation: '/api/simulation/stop',
};

/** build 工具默认最多等多久（秒），超过就返回 jobId 让调用方自己轮询 */
const DEFAULT_BUILD_WAIT_SECONDS = 120;
/** 轮询间隔 */
const BUILD_POLL_INTERVAL_MS = 2000;

const TOOLS = [
    {
        name: 'validate_hml',
        description:
            'Validate an HML file against the HML spec. Checks structure, target-engine support, ' +
            'referenced image/font files, text fonts, touch-target size, out-of-view and covered ' +
            'click targets, and attribute-name typos. Pass filePath (preferred: enables the checks ' +
            'that need the project root) or hmlContent. Returns errors and warnings.',
        inputSchema: {
            type: 'object',
            properties: {
                filePath: {
                    type: 'string',
                    description: 'Path to the .hml file, relative to the workspace or absolute.',
                },
                hmlContent: {
                    type: 'string',
                    description: 'Raw HML to validate. Without a project root, asset and engine checks are skipped.',
                },
            },
        },
    },
    {
        name: 'get_diagnostics',
        description:
            'Get the latest auto-validation results for every HML file the editor has seen. The extension ' +
            'validates on save and on disk changes anyway, so this is cheaper than calling validate_hml once ' +
            'per file. Returns { files: [{ file, errors, warnings, findings }], totals }. Only files that were ' +
            'saved or edited since VS Code started are included; use validate_hml for content that has not ' +
            'been written to disk yet.',
        inputSchema: {
            type: 'object',
            properties: {
                file: { type: 'string', description: 'Only return this file, e.g. ui/main.hml.' },
            },
        },
    },
    {
        name: 'get_current_selection',
        description:
            'Call this whenever the user asks what is selected or says "this" / "这个" / "选中的" about a control. ' +
            'The designer canvas selection is never in the IDE context (ide_selection is editor text, not canvas ' +
            'controls), so this tool is the only way to see it. ' +
            'Read what the user has selected in the HoneyGUI designer right now: project, page, and each ' +
            'selected component with its id, name, type, parent and position/size, plus `dirty` telling you ' +
            'whether the project has unsaved changes. Read this before editing when the user says "move this", ' +
            '"make this bigger" and similar — it tells you which control they mean without asking. Data comes ' +
            'from the live canvas, so a control the user just dragged but did not save already has its new ' +
            'coordinates. Read-only: no file is read or written, and nothing is saved. Works for both the ' +
            'VS Code designer and the browser designer (the user connects that session to the external AI ' +
            'from the page). If neither has an active page it returns NO_ACTIVE_DESIGNER / NOT_CONNECTED — ' +
            'that means "nothing is open now", not "the last selection".',
        inputSchema: { type: 'object', properties: {} },
    },
    {
        name: 'generate_code',
        description: 'Generate C code from the project HML files into src/. Returns the generator result.',
        inputSchema: { type: 'object', properties: {} },
    },
    {
        name: 'build',
        description:
            'Compile the project without launching the simulator. Runs as a background job: this call ' +
            'waits up to waitSeconds for it to finish and returns { success, diagnostics } where each ' +
            'diagnostic carries severity, file, line, column and message. If it is still compiling, it ' +
            'returns the jobId — call build_status to collect the result. Use this only when you need to ' +
            'know whether the code compiles; it is far slower than validate_hml and must not be run after ' +
            'every small edit.',
        inputSchema: {
            type: 'object',
            properties: {
                waitSeconds: {
                    type: 'number',
                    description: `How long to wait for the build before returning the jobId (default ${DEFAULT_BUILD_WAIT_SECONDS}).`,
                },
            },
        },
    },
    {
        name: 'build_status',
        description:
            'Get a background build job by id. state is running / succeeded / failed; when finished, ' +
            'result carries { success, diagnostics }. Omit jobId for the latest job.',
        inputSchema: {
            type: 'object',
            properties: {
                jobId: { type: 'string', description: 'Job id returned by build. Omit for the latest job.' },
            },
        },
    },
    {
        name: 'run_simulation',
        description: 'Generate, convert assets, compile and launch the simulator. Slow; opens a window.',
        inputSchema: { type: 'object', properties: {} },
    },
    {
        name: 'stop_simulation',
        description: 'Stop the running simulator.',
        inputSchema: { type: 'object', properties: {} },
    },
];

function send(message) {
    process.stdout.write(`${JSON.stringify(message)}\n`);
}

function reply(id, result) {
    send({ jsonrpc: '2.0', id, result });
}

function replyError(id, code, message) {
    send({ jsonrpc: '2.0', id, error: { code, message } });
}

/** 发一个请求到本机 HTTP 服务（扩展 API 或浏览器版会话桥）；GET 不带 body */
function request(method, route, body, port = PORT) {
    return new Promise((resolve, reject) => {
        const payload = method === 'POST' ? Buffer.from(JSON.stringify(body || {}), 'utf8') : null;
        const clientRequest = http.request(
            {
                host: HOST,
                port,
                path: route,
                method,
                headers: payload
                    ? { 'Content-Type': 'application/json', 'Content-Length': payload.length }
                    : undefined,
                timeout: 30 * 60 * 1000,
            },
            response => {
                const chunks = [];
                response.on('data', chunk => chunks.push(chunk));
                response.on('end', () => {
                    const text = Buffer.concat(chunks).toString('utf8');
                    let json;
                    try {
                        json = JSON.parse(text);
                    } catch {
                        resolve({ status: response.statusCode, json: { success: false, raw: text } });
                        return;
                    }
                    resolve({ status: response.statusCode, json });
                });
            }
        );
        clientRequest.on('timeout', () => clientRequest.destroy(new Error('request timed out')));
        clientRequest.on('error', reject);
        if (payload) {
            clientRequest.write(payload);
        }
        clientRequest.end();
    });
}

function post(route, body) {
    return request('POST', route, body);
}

function get(route) {
    return request('GET', route);
}

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * 选区有两个来源：
 * 1. VS Code 扩展（/api/selection）——打开着设计器时用
 * 2. 浏览器版会话桥（/selection）——用户把网页里的设计会话显式连给外部 AI 时用
 *
 * 先问扩展；扩展没跑或没打开设计器，再去问桥。两边都没有就明确说「没有活动的设计器」，
 * 绝不回退到上一次读到的选区。
 */
async function callGetCurrentSelection() {
    let extensionJson;
    let extensionError;
    try {
        extensionJson = (await get('/api/selection')).json;
    } catch (error) {
        extensionError = error;
    }

    if (extensionJson && extensionJson.success !== false) {
        return toolResult(extensionJson);
    }

    let bridgeJson;
    let bridgeError;
    try {
        bridgeJson = (await request('GET', '/selection', undefined, BRIDGE_PORT)).json;
    } catch (error) {
        bridgeError = error;
    }

    if (bridgeJson && bridgeJson.success !== false) {
        return toolResult(bridgeJson);
    }

    const notes = [];
    if (extensionError) {
        notes.push(`VS Code extension not reachable at ${HOST}:${PORT} (${extensionError.message})`);
    } else {
        const code = extensionJson && extensionJson.error && extensionJson.error.code;
        notes.push(`VS Code extension: ${code || 'no selection'}${extensionJson && extensionJson.error ? ` — ${extensionJson.error.message}` : ''}`);
    }
    if (bridgeError) {
        notes.push(`browser bridge not reachable at ${HOST}:${BRIDGE_PORT} (${bridgeError.message})`);
    } else {
        const code = bridgeJson && bridgeJson.error && bridgeJson.error.code;
        notes.push(`browser bridge: ${code || 'no selection'}${bridgeJson && bridgeJson.error ? ` — ${bridgeJson.error.message}` : ''}`);
    }

    return {
        content: [{
            type: 'text',
            text: 'No active designer page: nothing is currently selected that I can read.\n' +
                notes.join('\n') +
                '\nAsk the user to open an HML file in the designer (VS Code), or to connect the browser ' +
                'designer to the external AI (page button "Connect to External AI").',
        }],
        isError: true,
    };
}

/** 把扩展返回的 JSON 包成 MCP 工具结果 */
function toolResult(json) {
    const failed = json && json.success === false;
    return {
        content: [{ type: 'text', text: JSON.stringify(json, null, 2) }],
        isError: Boolean(failed),
    };
}

function unreachable(error) {
    return {
        content: [{
            type: 'text',
            text: `Cannot reach HoneyGUI Designer at ${HOST}:${PORT}. Is VS Code running with the extension active? (${error.message})`,
        }],
        isError: true,
    };
}

/**
 * 构建：起一个后台任务，最多等 waitSeconds，没结束就把 jobId 交回去。
 *
 * 一次全量编译要几分钟；同步等到底会让 MCP 客户端的工具调用超时，
 * 而超时之后结果就再也拿不到了。
 */
async function callBuild(args) {
    const waitSeconds = Number(args && args.waitSeconds !== undefined
        ? args.waitSeconds
        : DEFAULT_BUILD_WAIT_SECONDS);

    let started;
    try {
        started = await post('/api/build', {});
    } catch (error) {
        return unreachable(error);
    }

    const jobId = started.json && started.json.data && started.json.data.jobId;
    if (!jobId) {
        return toolResult(started.json);
    }

    const deadline = Date.now() + Math.max(0, waitSeconds) * 1000;
    let last;
    while (Date.now() < deadline) {
        await sleep(BUILD_POLL_INTERVAL_MS);
        let status;
        try {
            status = await get(`/api/build/status?id=${encodeURIComponent(jobId)}`);
        } catch (error) {
            return unreachable(error);
        }
        last = status.json && status.json.data;
        // 任务不存在（id 失效或扩展刚重启）：立刻返回，不要空转到超时
        if (!last) {
            return toolResult(status.json);
        }
        if (last.state && last.state !== 'running') {
            return toolResult(status.json);
        }
    }

    return {
        content: [{
            type: 'text',
            text: `Build is still running (jobId ${jobId}). Call build_status with this id to collect the result.\n` +
                JSON.stringify(last || {}, null, 2),
        }],
        isError: false,
    };
}

async function callBuildStatus(args) {
    const jobId = args && args.jobId ? String(args.jobId) : '';
    const route = jobId ? `/api/build/status?id=${encodeURIComponent(jobId)}` : '/api/build/status';
    try {
        return toolResult((await get(route)).json);
    } catch (error) {
        return unreachable(error);
    }
}

async function callTool(name, args) {
    // 构建走后台任务，不能按普通端点转发
    if (name === 'build') {
        return callBuild(args);
    }
    if (name === 'build_status') {
        return callBuildStatus(args);
    }
    if (name === 'get_current_selection') {
        return callGetCurrentSelection();
    }

    const route = ROUTES[name];
    if (!route) {
        throw new Error(`unknown tool: ${name}`);
    }

    let body = args || {};
    if (name === 'validate_hml') {
        if (!body.filePath && !body.hmlContent) {
            throw new Error('validate_hml needs either filePath or hmlContent');
        }
        // 只透传扩展认识的字段，避免把 MCP 客户端的额外参数送进去
        body = body.filePath
            ? { filePath: body.filePath, ...(body.previewLocale ? { previewLocale: body.previewLocale } : {}) }
            : { hmlContent: body.hmlContent, ...(body.previewLocale ? { previewLocale: body.previewLocale } : {}) };
    }

    let response;
    try {
        // diagnostics / selection 是 GET 端点
        if (name === 'get_diagnostics') {
            response = await get(body.file ? `${route}?file=${encodeURIComponent(body.file)}` : route);
        } else {
            response = await post(route, body);
        }
    } catch (error) {
        return unreachable(error);
    }

    const ok = response.json && response.json.success !== false;
    return {
        content: [{ type: 'text', text: JSON.stringify(response.json, null, 2) }],
        isError: !ok,
    };
}

async function handle(message) {
    const { id, method, params } = message;
    // 通知（无 id）不需要响应
    const isNotification = id === undefined || id === null;

    switch (method) {
        case 'initialize':
            if (isNotification) return;
            reply(id, {
                protocolVersion: params?.protocolVersion || PROTOCOL_VERSION,
                capabilities: { tools: {} },
                serverInfo: SERVER_INFO,
                instructions: SERVER_INSTRUCTIONS,
            });
            return;

        case 'notifications/initialized':
            return;

        case 'ping':
            if (isNotification) return;
            reply(id, {});
            return;

        case 'tools/list':
            if (isNotification) return;
            reply(id, { tools: TOOLS });
            return;

        case 'tools/call': {
            const name = params?.name;
            try {
                const result = await callTool(name, params?.arguments);
                if (isNotification) return;
                reply(id, result);
            } catch (error) {
                if (isNotification) return;
                reply(id, { content: [{ type: 'text', text: error.message }], isError: true });
            }
            return;
        }

        default:
            if (!isNotification) {
                replyError(id, -32601, `Method not found: ${method}`);
            }
    }
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', line => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let message;
    try {
        message = JSON.parse(trimmed);
    } catch {
        process.stderr.write(`honeygui-mcp: ignoring malformed JSON line\n`);
        return;
    }
    // 并发处理：build 可能跑几分钟，不能阻塞 ping
    handle(message).catch(error => {
        process.stderr.write(`honeygui-mcp: ${error && error.stack ? error.stack : error}\n`);
    });
});

process.stderr.write(`honeygui-mcp: forwarding to ${HOST}:${PORT}\n`);
