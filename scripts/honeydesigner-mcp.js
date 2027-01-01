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
 *       "honeydesigner-mcp": {
 *         "command": "node",
 *         "args": ["<扩展安装目录>/scripts/honeydesigner-mcp.js"]
 *       }
 *     }
 *   }
 *
 * 只用浏览器版、没装插件时，用 npm 包的 `honeydesigner mcp` 子命令（同一份脚本）：
 *
 *   "honeydesigner-mcp": { "command": "npx", "args": ["-y", "@realmcu/honeydesigner", "mcp"] }
 *
 * 打开工程时扩展会在工程根目录写好这份 .mcp.json（见 McpConfigWriter），用户只需批准一次。
 *
 * 两种设计器都能接：
 * - VS Code 版：转发到扩展的 HTTP API（默认 38912，HONEYGUI_API_PORT 覆盖）
 * - 浏览器版：本脚本启动时顺带拉起会话桥（38913，HONEYGUI_BRIDGE_PORT 覆盖），
 *   页面在顶栏点「连接到外部 AI」、输入配对码连上来。配对码随 get_current_selection
 *   的「未连接」结果交给 AI，由 AI 转告用户——不用另开终端。
 *   同时开着多个 AI 会话时，第一个占到端口的当桥，其他的直接问它。
 *
 * 零依赖：只用 Node 内置模块，不需要 npm install。stdout 是协议通道，
 * 任何调试信息一律走 stderr。
 */
'use strict';

const http = require('http');
const readline = require('readline');
const { startBridge, SERVICE_NAME: BRIDGE_SERVICE_NAME } = require('./honeydesigner-bridge.js');

const HOST = '127.0.0.1';
const PORT = Number(process.env.HONEYGUI_API_PORT || 38912);
/** 浏览器版会话桥的端口（scripts/honeydesigner-bridge.js） */
const BRIDGE_PORT = Number(process.env.HONEYGUI_BRIDGE_PORT || 38913);

/** 本进程自己起的会话桥；端口被别的 AI 会话占着时为 undefined，直接去问那个桥 */
let ownBridge;

function logStderr(line) {
    process.stderr.write(`honeydesigner-mcp: ${line}\n`);
}

/**
 * 启动时尝试当桥。失败（多半是另一个 AI 会话已经在当）不影响 VS Code 版的工具，
 * 读选区时会去问占着端口的那个桥。
 */
async function ensureBridge() {
    if (ownBridge) {
        return;
    }
    try {
        ownBridge = await startBridge({ port: BRIDGE_PORT, log: line => logStderr(`bridge: ${line}`) });
        logStderr(`browser session bridge listening on ${HOST}:${BRIDGE_PORT}`);
    } catch (error) {
        if (error && error.code === 'EADDRINUSE') {
            logStderr(`port ${BRIDGE_PORT} is taken; using the bridge that is already running there`);
        } else {
            logStderr(`browser session bridge failed to start: ${error && error.message}`);
        }
    }
}
const PROTOCOL_VERSION = '2024-11-05';
/**
 * 版本取自脚本所在包的 package.json：VSIX 里是插件版本，npm 包里是包版本（两者同步）。
 * 读不到就用 unknown，不影响工具本身。
 */
function readOwnVersion() {
    try {
        return String(require('../package.json').version || 'unknown');
    } catch {
        return 'unknown';
    }
}

const SERVER_INFO = { name: 'honeydesigner-mcp', version: readOwnVersion() };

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
    get_component_info: '/api/component',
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
        name: 'get_component_info',
        description:
            'Locate one control by id: the HML node (file, line, snippet), the images and fonts it references, ' +
            'the events bound in the HML, and where each callback is implemented in the project sources. ' +
            'Use this after get_current_selection to find what to edit, especially for callbacks. ' +
            'callback.definition is only present when exactly one real implementation exists; generated weak ' +
            'stubs are listed separately so they are not mistaken for user code. ' +
            'eventsUnbound=true means the HML binds no event — that does NOT mean the C code ignores the ' +
            'control, it may drive it directly by id. Returns COMPONENT_NOT_FOUND rather than guessing ' +
            '(a control added just now has to be saved first).',
        inputSchema: {
            type: 'object',
            properties: {
                componentId: { type: 'string', description: 'Component id, e.g. btn_play.' },
                file: {
                    type: 'string',
                    description: 'HML file to look in, relative to the workspace or absolute. ' +
                        'Omit to use the file open in the active designer.',
                },
            },
            required: ['componentId'],
        },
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
    {
        name: 'sim_state',
        description:
            'Read the live widget tree from the running simulator: current view, screen size, draw frame counter, ' +
            'stability flag, and every widget with id, type, absolute screen rect, parent-relative rect, hidden/active, ' +
            'opacity and text. Optional id returns matching subtrees; depth limits levels; visibleOnly drops hidden ones. ' +
            'Use after run_simulation (or when the user already has the simulator open) to check what the running UI really shows ' +
            'instead of inferring from HML.',
        inputSchema: {
            type: 'object',
            properties: {
                id: { type: 'string', description: 'Only return widgets whose id matches this name.' },
                depth: { type: 'number', description: 'Maximum levels below the returned nodes; omit for the whole tree.' },
                visibleOnly: { type: 'boolean', description: 'Skip hidden widgets and their subtrees.' },
            },
        },
    },
    {
        name: 'sim_tap',
        description:
            'Tap a widget in the running simulator by id (center of its absolute rect) or by x/y screen coordinates. ' +
            'Sends touch down/up through the same path as real touch input, waits for the screen to settle, and returns ' +
            'the target, settle info, current view and the widget-tree diff (added/removed/changed) caused by the tap. ' +
            'Use it to verify navigation, callbacks and layout changes in a real run.',
        inputSchema: {
            type: 'object',
            properties: {
                id: { type: 'string', description: 'Widget id to tap.' },
                x: { type: 'number', description: 'Screen x coordinate (with y), used when id is omitted.' },
                y: { type: 'number', description: 'Screen y coordinate (with x), used when id is omitted.' },
                holdMs: { type: 'number', description: 'Optional hold duration between touch down and up, in ms.' },
            },
        },
    },
    {
        name: 'sim_drag',
        description:
            'Drag in the running simulator from one point (widget id or x/y) to another and wait for the screen to settle. ' +
            'Returns the target, settle info, current view and the widget-tree diff. Use it to verify sliders, lists, swipes ' +
            'and swipe-to-switch views.',
        inputSchema: {
            type: 'object',
            properties: {
                fromId: { type: 'string', description: 'Widget id to start from (its center).' },
                fromX: { type: 'number', description: 'Start x (with fromY) when fromId is omitted.' },
                fromY: { type: 'number', description: 'Start y (with fromX) when fromId is omitted.' },
                toId: { type: 'string', description: 'Widget id to end on (its center).' },
                toX: { type: 'number', description: 'End x (with toY) when toId is omitted.' },
                toY: { type: 'number', description: 'End y (with toX) when toId is omitted.' },
                durationMs: { type: 'number', description: 'Drag duration in ms. Default 200.' },
            },
        },
    },
    {
        name: 'sim_wait',
        description:
            'Wait in the running simulator: a fixed number of milliseconds, or until the screen stops changing (settle) ' +
            'with a timeout. Use settle to let animations or timers finish before reading state or taking a screenshot.',
        inputSchema: {
            type: 'object',
            properties: {
                ms: { type: 'number', description: 'Fixed wait in milliseconds.' },
                settle: { type: 'boolean', description: 'Wait until the screen stops redrawing.' },
                timeoutMs: { type: 'number', description: 'Timeout for settle in ms. Default 2000.' },
            },
        },
    },
    {
        name: 'sim_screenshot',
        description:
            'Capture the running simulator frame (whole screen, one widget by id, or an x,y,w,h rect) and save it as a PNG ' +
            'under the project (.honeygui/sim/). Returns the file path, width and height. Prefer sim_state for layout/logic checks; ' +
            'use a screenshot when pixels matter: custom drawing, images, fonts, styles, effects.',
        inputSchema: {
            type: 'object',
            properties: {
                id: { type: 'string', description: 'Capture only the on-screen rect of this widget.' },
                rect: { type: 'string', description: 'Capture only this rect, formatted as x,y,w,h.' },
            },
        },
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

    // 启动时没抢到端口、而占着的那个进程已经退了：现在补当一次桥
    await ensureBridge();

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

    // 浏览器版还没连：把配对码交给 AI，由它转告用户。码只能从本机读到，网页拿不到
    const bridgeCode = bridgeJson && bridgeJson.error && bridgeJson.error.code;
    if (bridgeCode === 'NOT_CONNECTED') {
        const pairingCode = await readPairingCode();
        if (pairingCode) {
            return notConnectedResult(pairingCode, extensionJson, extensionError);
        }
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

/** 读会话桥的配对码；桥不是本服务（端口被别的程序占了）时返回 undefined */
async function readPairingCode() {
    if (ownBridge) {
        return ownBridge.code;
    }
    try {
        const health = (await request('GET', '/health', undefined, BRIDGE_PORT)).json;
        if (!health || health.service !== BRIDGE_SERVICE_NAME) {
            return undefined;
        }
        const pairing = (await request('GET', '/pairing', undefined, BRIDGE_PORT)).json;
        return pairing && pairing.data && pairing.data.code ? String(pairing.data.code) : undefined;
    } catch {
        return undefined;
    }
}

/**
 * 两边都没有活动设计器、而浏览器版可以连接时的结果。
 *
 * 写给模型看的：配对码要原样转告用户。用户可能根本没用浏览器版，
 * 所以 VS Code 版的路也一并给出，让模型按用户的情况选一种说。
 */
function notConnectedResult(pairingCode, extensionJson, extensionError) {
    const vscodeState = extensionError
        ? 'the VS Code extension is not running'
        : `the VS Code extension answered ${(extensionJson && extensionJson.error && extensionJson.error.code) || 'no selection'}`;
    return {
        content: [{
            type: 'text',
            text: JSON.stringify({
                success: false,
                error: {
                    code: 'NOT_CONNECTED',
                    message: `No designer page is connected, so nothing is selected that can be read (${vscodeState}).`,
                },
                pairingCode,
                tellUser: [
                    'If you are using the browser designer: click "Connect to External AI" in the page top bar ' +
                    `and enter the pairing code ${pairingCode}.`,
                    'If you are using VS Code: open the HML file in the HoneyDesigner designer.',
                    'Then select a control and ask again.',
                ],
                note: 'Relay the pairing code to the user exactly as given. Do not guess the selection or reuse an earlier one.',
            }, null, 2),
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

/**
 * 控件定位：查 VS Code 扩展。浏览器版没有这条端点（定位要扫工程源码，
 * 页面里只有虚拟文件系统），此时给出明确说明而不是空结果。
 */
async function callGetComponentInfo(args) {
    const componentId = args && args.componentId ? String(args.componentId) : '';
    if (!componentId) {
        throw new Error('get_component_info needs componentId (call get_current_selection to get it)');
    }
    const params = new URLSearchParams({ id: componentId });
    if (args && args.file) {
        params.set('file', String(args.file));
    }
    try {
        return toolResult((await get(`/api/component?${params.toString()}`)).json);
    } catch (error) {
        return {
            content: [{
                type: 'text',
                text: `Cannot reach the HoneyGUI Designer VS Code extension at ${HOST}:${PORT} (${error.message}). `
                    + 'get_component_info scans the project sources, so it needs the VS Code extension; '
                    + 'the browser designer only reports the selection.',
            }],
            isError: true,
        };
    }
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

/** 仿真运行时检查：从扩展端点拿完整控件树快照 */
async function fetchSimState() {
    const response = await get('/api/simulation/inspect/state');
    const json = response.json || {};
    if (json.success === false || !json.data) {
        throw Object.assign(new Error((json.error && json.error.message) || 'simulator state unavailable'), { payload: json });
    }
    return json.data;
}

/** 树拍平成 key → 节点，用于对比动作前后的变化（与 DSH 插件侧同规则） */
function snapshotIndex(snapshot) {
    const map = new Map();
    const rootNode = snapshot && snapshot.root;
    if (!rootNode || typeof rootNode !== 'object') return map;
    const counts = new Map();
    const walk = (node, nodePath) => {
        if (!node || typeof node !== 'object') return;
        const id = typeof node.id === 'string' ? node.id : '';
        const base = id ? `id:${id}` : `path:${nodePath}`;
        const seen = counts.get(base) || 0;
        counts.set(base, seen + 1);
        const key = seen === 0 ? base : `${base}#${seen}`;
        map.set(key, { node });
        const children = Array.isArray(node.children) ? node.children : [];
        children.forEach((child, index) => walk(child, nodePath ? `${nodePath}.${index}` : String(index)));
    };
    walk(rootNode, '');
    return map;
}

function summaryOfNode(entry) {
    const node = entry.node || {};
    const rect = Array.isArray(node.rect) ? node.rect.map(Number) : [0, 0, 0, 0];
    return {
        id: String(node.id || ''),
        type: String(node.type || ''),
        rect,
        text: String(node.text || ''),
    };
}

function diffSnapshots(before, after, limit = 40) {
    const a = snapshotIndex(before);
    const b = snapshotIndex(after);
    const added = [];
    const removed = [];
    const changed = [];
    for (const [key, entry] of b) {
        if (!a.has(key) && added.length < limit) added.push(summaryOfNode(entry));
    }
    for (const [key, entry] of a) {
        if (!b.has(key)) {
            if (removed.length < limit) removed.push(summaryOfNode(entry));
            continue;
        }
        const na = entry.node;
        const nb = b.get(key).node;
        const fields = [
            ['rect', JSON.stringify(na.rect || []), JSON.stringify(nb.rect || [])],
            ['hidden', String(na.hidden === true), String(nb.hidden === true)],
            ['active', String(na.active === true), String(nb.active === true)],
            ['text', String(na.text || ''), String(nb.text || '')],
            ['opacity', String(na.opacity === undefined ? '' : na.opacity), String(nb.opacity === undefined ? '' : nb.opacity)],
        ];
        for (const [field, p, q] of fields) {
            if (p !== q && changed.length < limit) {
                changed.push({ id: String(na.id || ''), field, before: p, after: q });
            }
        }
    }
    return { added, removed, changed };
}

async function callSimState(args) {
    const params = new URLSearchParams();
    if (args && args.id) params.set('id', String(args.id));
    if (args && Number.isFinite(args.depth) && args.depth >= 0) params.set('depth', String(Math.floor(args.depth)));
    if (args && args.visibleOnly === true) params.set('visibleOnly', '1');
    const route = `/api/simulation/inspect/state${params.toString() ? `?${params.toString()}` : ''}`;
    try {
        return toolResult((await get(route)).json);
    } catch (error) {
        return unreachable(error);
    }
}

/** 动作类工具：state(前) → 注入动作 → state(后) → 算 diff */
async function callSimGesture(route, payload) {
    try {
        const before = await fetchSimState();
        const action = await post(route, payload);
        if (!action.json || action.json.success === false) {
            return toolResult(action.json || { success: false, error: { code: 'SIM_ACTION_FAILED', message: 'simulator rejected the gesture' } });
        }
        const after = await fetchSimState();
        const result = action.json.data || {};
        const diff = diffSnapshots(before, after);
        return toolResult({
            success: true,
            data: {
                viewBefore: String(before.view || ''),
                viewAfter: String(after.view || ''),
                viewChanged: String(before.view || '') !== String(after.view || ''),
                targetId: String((result.target && result.target.id) || ''),
                targetHit: String((result.target && result.target.hit) || ''),
                targetCenter: Array.isArray(result.target && result.target.center)
                    ? result.target.center.map(Number)
                    : [0, 0],
                settledStable: Boolean(result.settled && result.settled.stable === true),
                settledFrames: Number((result.settled && result.settled.frames) || 0),
                settledMs: Number((result.settled && result.settled.ms) || 0),
                settledFps: Number((result.settled && result.settled.fps) || 0),
                ...diff,
            },
        });
    } catch (error) {
        if (error && error.payload) return toolResult(error.payload);
        return unreachable(error);
    }
}

async function callSimTap(args) {
    const payload = {};
    if (args && args.id) payload.id = String(args.id);
    const hasXY = args && Number.isFinite(args.x) && Number.isFinite(args.y);
    if (hasXY) {
        payload.x = Math.round(args.x);
        payload.y = Math.round(args.y);
    }
    if (!payload.id && !hasXY) {
        throw new Error('sim_tap needs id, or both x and y');
    }
    if (args && Number.isFinite(args.holdMs)) payload.holdMs = Math.round(args.holdMs);
    return callSimGesture('/api/simulation/inspect/tap', payload);
}

async function callSimDrag(args) {
    const payload = {};
    if (args && args.fromId) payload.from = { id: String(args.fromId) };
    else if (args && Number.isFinite(args.fromX) && Number.isFinite(args.fromY)) {
        payload.from = { x: Math.round(args.fromX), y: Math.round(args.fromY) };
    } else {
        throw new Error('sim_drag needs fromId, or both fromX and fromY');
    }
    if (args && args.toId) payload.to = { id: String(args.toId) };
    else if (args && Number.isFinite(args.toX) && Number.isFinite(args.toY)) {
        payload.to = { x: Math.round(args.toX), y: Math.round(args.toY) };
    } else {
        throw new Error('sim_drag needs toId, or both toX and toY');
    }
    if (args && Number.isFinite(args.durationMs)) payload.durationMs = Math.max(1, Math.round(args.durationMs));
    return callSimGesture('/api/simulation/inspect/drag', payload);
}

async function callSimWait(args) {
    const payload = args && args.settle === true
        ? { settle: true, timeoutMs: Number.isFinite(args.timeoutMs) ? Math.max(1, Math.round(args.timeoutMs)) : 2000 }
        : { ms: args && Number.isFinite(args.ms) ? Math.max(0, Math.round(args.ms)) : 0 };
    try {
        return toolResult((await post('/api/simulation/inspect/wait', payload)).json);
    } catch (error) {
        return unreachable(error);
    }
}

async function callSimScreenshot(args) {
    const params = new URLSearchParams();
    if (args && args.id) params.set('id', String(args.id));
    if (args && args.rect) params.set('rect', String(args.rect));
    const route = `/api/simulation/inspect/screenshot${params.toString() ? `?${params.toString()}` : ''}`;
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
    if (name === 'get_component_info') {
        return callGetComponentInfo(args);
    }
    if (name === 'sim_state') {
        return callSimState(args);
    }
    if (name === 'sim_tap') {
        return callSimTap(args);
    }
    if (name === 'sim_drag') {
        return callSimDrag(args);
    }
    if (name === 'sim_wait') {
        return callSimWait(args);
    }
    if (name === 'sim_screenshot') {
        return callSimScreenshot(args);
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
        process.stderr.write(`honeydesigner-mcp: ignoring malformed JSON line\n`);
        return;
    }
    // 并发处理：build 可能跑几分钟，不能阻塞 ping
    handle(message).catch(error => {
        process.stderr.write(`honeydesigner-mcp: ${error && error.stack ? error.stack : error}\n`);
    });
});

// AI 工具关掉时 stdin 结束：关桥再退出，端口不留给僵尸进程
rl.on('close', () => {
    const closing = ownBridge ? ownBridge.close() : Promise.resolve();
    void closing.finally(() => process.exit(0));
});

process.stderr.write(`honeydesigner-mcp: forwarding to ${HOST}:${PORT}\n`);
// 浏览器版会话桥随 MCP 一起起来：用户不用另开终端
void ensureBridge();
