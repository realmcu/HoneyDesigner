#!/usr/bin/env node
/**
 * 浏览器版会话桥：把「网页里打开的 HoneyDesigner」接给本机的外部 AI。
 *
 * 为什么需要它：浏览器版是纯静态站点（可放任意托管，甚至 file:// 直接打开），
 * 页面里没有服务端。VS Code 版可以由扩展监听 38912，浏览器版不行——只能反过来：
 * 页面主动连到这个桥，桥再把外部 AI 的请求转给页面。
 *
 * 两种用法：
 * 1. 由 honeydesigner-mcp.js 内嵌（正常用法）：AI 工具启动 MCP 时桥随之启动，不用另开终端。
 *    配对码随 get_current_selection 的「未连接」结果交给 AI，由 AI 转告用户。
 * 2. 单独运行（调试）：node scripts/honeydesigner-bridge.js，配对码打印在终端。
 *
 * 连接的显式性由配对码保证：用户在页面里输入它才算连上。配对码只能从 /pairing 读，
 * 而 /pairing 和 /selection 一律拒绝浏览器发出的请求，任意网页既拿不到码，也读不到选区。
 *
 * 端口默认 38913，用 HONEYGUI_BRIDGE_PORT 覆盖。零依赖：只用 Node 内置模块。
 *
 * 接口：
 *   GET  /health                       桥状态
 *   GET  /pairing                      配对码（仅本机工具；带 Origin 头一律拒绝）
 *   POST /connect    {code, label}     页面凭配对码建立会话 → {sessionId}
 *   GET  /events?session=<id>          页面长轮询取请求（25s 无请求返回 204）
 *   POST /reply      {sessionId, requestId, data|error}
 *   POST /disconnect {sessionId}       页面关闭 / 用户点断开
 *   GET  /selection                    给外部 AI 读选区（仅本机工具；带 Origin 头一律拒绝）
 */
'use strict';

const http = require('http');
const crypto = require('crypto');

const HOST = '127.0.0.1';
const DEFAULT_BRIDGE_PORT = 38913;
/** /health 里的服务名：MCP 据此判断端口上跑的是不是本桥 */
const SERVICE_NAME = 'HoneyGUI external AI bridge';
const MAX_BODY_BYTES = 1024 * 1024;

/** 长轮询挂多久（毫秒）：比浏览器默认的 30s 空闲超时短一点 */
const POLL_TIMEOUT_MS = 25000;
/** 等页面回快照的上限 */
const SELECTION_TIMEOUT_MS = 8000;
/** 页面超过这么久没来轮询，视为已关闭 */
const SESSION_IDLE_MS = 60000;
/** 配对码试错限制：一分钟内最多 10 次失败 */
const MAX_FAILED_ATTEMPTS = 10;
const FAILED_ATTEMPT_WINDOW_MS = 60000;

function randomCode() {
    return String(crypto.randomInt(0, 1000000)).padStart(6, '0');
}

/** 会话：一个连上来的页面标签页 */
class Session {
    constructor(id, label) {
        this.id = id;
        this.label = label;
        this.connectedAt = Date.now();
        this.lastPollAt = Date.now();
        /** 待页面领取的请求 */
        this.queue = [];
        /** 正在挂着的长轮询 */
        this.waiters = [];
        /** requestId → 等待回执的 resolver */
        this.pending = new Map();
    }

    /** 把一个请求交给页面：有人挂着长轮询就直接给，否则排队 */
    dispatch(request) {
        const waiter = this.waiters.shift();
        if (waiter) {
            waiter(request);
            return;
        }
        this.queue.push(request);
    }

    /** 挂一个长轮询；超时返回 null（调用方回 204） */
    poll(timeoutMs) {
        const queued = this.queue.shift();
        if (queued) {
            return Promise.resolve(queued);
        }
        return new Promise(resolve => {
            const timer = setTimeout(() => {
                this.waiters = this.waiters.filter(w => w !== deliver);
                resolve(null);
            }, timeoutMs);
            const deliver = request => {
                clearTimeout(timer);
                resolve(request);
            };
            this.waiters.push(deliver);
        });
    }

    /** 页面回执 */
    settle(requestId, payload) {
        const pending = this.pending.get(requestId);
        if (!pending) {
            return;
        }
        clearTimeout(pending.timer);
        this.pending.delete(requestId);
        pending.resolve(payload);
    }

    /** 等一个指定 requestId 的回执；超时返回 undefined */
    await(requestId, timeoutMs) {
        return new Promise(resolve => {
            const timer = setTimeout(() => {
                this.pending.delete(requestId);
                resolve(undefined);
            }, timeoutMs);
            this.pending.set(requestId, { resolve, timer });
        });
    }

    dispose() {
        for (const [, pending] of this.pending) {
            clearTimeout(pending.timer);
            pending.resolve(undefined);
        }
        this.pending.clear();
        for (const waiter of this.waiters) {
            waiter(null);
        }
        this.waiters = [];
    }
}

function json(res, statusCode, body, extraHeaders) {
    const text = JSON.stringify(body);
    res.writeHead(statusCode, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(text),
        'X-Content-Type-Options': 'nosniff',
        ...extraHeaders,
    });
    res.end(text);
}

function fail(res, statusCode, code, message, extraHeaders) {
    json(res, statusCode, { success: false, error: { code, message } }, extraHeaders);
}

/**
 * 页面会话接口（/connect /events /reply /disconnect /health）的 CORS 头。
 * 这几个接口靠配对码把关，所以允许跨域；/pairing 与 /selection 不带 CORS，也不接受浏览器请求。
 */
function corsHeaders(req) {
    return {
        'Access-Control-Allow-Origin': req.headers.origin || '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type',
        'Access-Control-Max-Age': '600',
        Vary: 'Origin',
        'Cache-Control': 'no-store',
    };
}

/** 浏览器发出的跨站请求一定带 Origin。本机 AI 工具的请求没有。 */
function isBrowserRequest(req) {
    return req.headers.origin !== undefined;
}

function readBody(req) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let size = 0;
        req.on('data', chunk => {
            size += chunk.length;
            if (size > MAX_BODY_BYTES) {
                reject(new Error('Request body too large'));
                req.destroy();
                return;
            }
            chunks.push(chunk);
        });
        req.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            if (!text.trim()) {
                resolve({});
                return;
            }
            try {
                resolve(JSON.parse(text));
            } catch {
                reject(new Error('Invalid JSON in request body'));
            }
        });
        req.on('error', reject);
    });
}

/**
 * 启动一个会话桥。端口被占用时 reject（error.code === 'EADDRINUSE'），
 * 调用方据此判断是否已有别的进程在当桥。
 *
 * @param {{ port?: number, code?: string, log?: (line: string) => void }} [options]
 * @returns {Promise<{ port: number, code: string, sessionCount: () => number, close: () => Promise<void> }>}
 */
function startBridge(options = {}) {
    const port = Number(options.port || DEFAULT_BRIDGE_PORT);
    const code = options.code ? String(options.code) : randomCode();
    const log = options.log || (() => {});

    /** sessionId → Session */
    const sessions = new Map();
    let failedAttempts = [];
    let requestSeq = 0;

    function pairingLockedOut() {
        const now = Date.now();
        failedAttempts = failedAttempts.filter(at => now - at < FAILED_ATTEMPT_WINDOW_MS);
        return failedAttempts.length >= MAX_FAILED_ATTEMPTS;
    }

    /**
     * Host 只能是本机地址：DNS 重绑定把恶意域名解析到 127.0.0.1 时，Host 仍是那个域名，
     * 且同源请求不带 Origin——不查 Host 的话，恶意页面能读到 /pairing 和 /selection。
     */
    function hostAllowed(req) {
        const host = (req.headers.host || '').toLowerCase();
        return host === `127.0.0.1:${port}` || host === `localhost:${port}`;
    }

    /** 等一个会话的选区快照：发请求 → 页面取走 → 页面回执 */
    function readSelection(session) {
        const requestId = `selection-${++requestSeq}`;
        const waiting = session.await(requestId, SELECTION_TIMEOUT_MS);
        session.dispatch({ id: requestId, kind: 'selection' });
        return waiting;
    }

    async function handleRequest(req, res) {
        const url = new URL(req.url || '/', `http://${HOST}:${port}`);
        const method = req.method || 'GET';

        if (!hostAllowed(req)) {
            fail(res, 403, 'FORBIDDEN', `Invalid Host header: ${req.headers.host || '(empty)'}`);
            return;
        }

        // 只给本机 AI 工具的接口：不接受任何网页调用，也不回 CORS 头
        const aiOnly = url.pathname === '/selection' || url.pathname === '/pairing';
        if (aiOnly && isBrowserRequest(req)) {
            fail(res, 403, 'FORBIDDEN', 'Requests from web pages are not allowed on this endpoint');
            return;
        }
        const cors = aiOnly ? {} : corsHeaders(req);

        if (method === 'OPTIONS') {
            res.writeHead(204, cors);
            res.end();
            return;
        }

        if (method === 'GET' && url.pathname === '/health') {
            json(res, 200, {
                status: 'ok',
                service: SERVICE_NAME,
                port,
                sessions: sessions.size,
                connected: sessions.size > 0,
            }, cors);
            return;
        }

        if (method === 'GET' && url.pathname === '/pairing') {
            json(res, 200, { success: true, data: { code, connected: sessions.size > 0 } });
            return;
        }

        if (method === 'POST' && url.pathname === '/connect') {
            if (pairingLockedOut()) {
                fail(res, 429, 'TOO_MANY_ATTEMPTS', 'Too many wrong pairing codes. Wait a minute and try again.', cors);
                return;
            }
            const body = await readBody(req);
            if (String(body.code || '') !== code) {
                failedAttempts.push(Date.now());
                fail(res, 403, 'INVALID_CODE', 'Wrong pairing code. Ask the AI tool for the current code.', cors);
                return;
            }
            const id = crypto.randomUUID();
            sessions.set(id, new Session(id, typeof body.label === 'string' ? body.label : ''));
            log(`session ${id} connected (${sessions.size} total)`);
            json(res, 200, { success: true, data: { sessionId: id } }, cors);
            return;
        }

        if (method === 'GET' && url.pathname === '/events') {
            const session = sessions.get(url.searchParams.get('session') || '');
            if (!session) {
                fail(res, 404, 'NOT_CONNECTED', 'This session is no longer connected.', cors);
                return;
            }
            session.lastPollAt = Date.now();
            const request = await session.poll(POLL_TIMEOUT_MS);
            if (!request) {
                // 没有请求：204 让页面立刻再挂一次
                res.writeHead(204, cors);
                res.end();
                return;
            }
            json(res, 200, { success: true, data: { request } }, cors);
            return;
        }

        if (method === 'POST' && url.pathname === '/reply') {
            const body = await readBody(req);
            const session = sessions.get(String(body.sessionId || ''));
            if (!session) {
                fail(res, 404, 'NOT_CONNECTED', 'This session is no longer connected.', cors);
                return;
            }
            session.lastPollAt = Date.now();
            session.settle(String(body.requestId || ''), body.error ? { error: body.error } : { data: body.data });
            json(res, 200, { success: true }, cors);
            return;
        }

        if (method === 'POST' && url.pathname === '/disconnect') {
            const body = await readBody(req);
            const session = sessions.get(String(body.sessionId || ''));
            if (session) {
                session.dispose();
                sessions.delete(session.id);
                log(`session ${session.id} disconnected (${sessions.size} total)`);
            }
            json(res, 200, { success: true }, cors);
            return;
        }

        if (method === 'GET' && url.pathname === '/selection') {
            if (sessions.size === 0) {
                fail(res, 503, 'NOT_CONNECTED',
                    'No browser design session is connected. The user has to click "Connect to External AI" in the page and enter the pairing code.');
                return;
            }
            if (sessions.size > 1) {
                json(res, 409, {
                    success: false,
                    error: {
                        code: 'AMBIGUOUS_SESSION',
                        message: `${sessions.size} browser tabs are connected. Ask the user to keep one connected and disconnect the others.`,
                    },
                    sessions: [...sessions.values()].map(session => ({
                        id: session.id,
                        label: session.label,
                        connectedAt: session.connectedAt,
                    })),
                });
                return;
            }

            const session = sessions.values().next().value;
            session.lastPollAt = Date.now();
            const result = await readSelection(session);
            if (!result) {
                fail(res, 504, 'SELECTION_TIMEOUT',
                    'The connected page did not return a selection in time. Is the browser tab still open?');
                return;
            }
            if (result.error) {
                fail(res, 500, 'SELECTION_FAILED', String(result.error));
                return;
            }
            json(res, 200, { success: true, data: result.data });
            return;
        }

        fail(res, 404, 'NOT_FOUND', `Endpoint ${method} ${url.pathname} not found`, cors);
    }

    const server = http.createServer((req, res) => {
        handleRequest(req, res).catch(error => {
            log(`error: ${error && error.stack ? error.stack : error}`);
            if (!res.headersSent) {
                fail(res, 500, 'INTERNAL_ERROR', (error && error.message) || 'Internal error');
            } else {
                res.end();
            }
        });
    });

    // 定期清掉已关闭的页面（关标签页时不会总是发得出去 /disconnect）
    const sweeper = setInterval(() => {
        const now = Date.now();
        for (const [id, session] of sessions) {
            if (now - session.lastPollAt > SESSION_IDLE_MS) {
                session.dispose();
                sessions.delete(id);
                log(`session ${id} timed out (${sessions.size} total)`);
            }
        }
    }, 15000);
    sweeper.unref();

    return new Promise((resolve, reject) => {
        server.once('error', error => {
            clearInterval(sweeper);
            reject(error);
        });
        server.listen(port, HOST, () => {
            // 监听成功后的错误只记日志：内嵌在 MCP 里时不能让它把整个进程带崩
            server.on('error', error => log(`server error: ${error.message}`));
            resolve({
                port,
                code,
                sessionCount: () => sessions.size,
                close: () => new Promise(done => {
                    clearInterval(sweeper);
                    for (const session of sessions.values()) {
                        session.dispose();
                    }
                    sessions.clear();
                    server.close(() => done());
                    // 挂着的长轮询会让 close 一直等下去
                    if (typeof server.closeAllConnections === 'function') {
                        server.closeAllConnections();
                    }
                }),
            });
        });
    });
}

module.exports = { startBridge, DEFAULT_BRIDGE_PORT, SERVICE_NAME };

// 单独运行：调试用
if (require.main === module) {
    const port = Number(process.env.HONEYGUI_BRIDGE_PORT || DEFAULT_BRIDGE_PORT);
    startBridge({
        port,
        code: process.env.HONEYGUI_BRIDGE_CODE,
        log: line => console.log(`[bridge] ${line}`),
    }).then(bridge => {
        console.log('');
        console.log('  HoneyGUI external AI bridge (standalone, for debugging)');
        console.log(`  listening on http://${HOST}:${bridge.port}`);
        console.log('');
        console.log(`  Pairing code: ${bridge.code}`);
        console.log('');
        console.log('  Normally the honeydesigner-mcp server runs this bridge for you.');
        console.log('');
        for (const signal of ['SIGINT', 'SIGTERM']) {
            process.on(signal, () => {
                void bridge.close().then(() => process.exit(0));
            });
        }
    }).catch(error => {
        if (error && error.code === 'EADDRINUSE') {
            console.error(`Port ${port} is already in use — most likely an AI tool is already running the bridge through the honeydesigner-mcp server.`);
        } else {
            console.error('[bridge]', error);
        }
        process.exit(1);
    });
}
