#!/usr/bin/env node
/**
 * 浏览器版会话桥：把「网页里打开的 HoneyDesigner」接给本机的外部 AI。
 *
 * 为什么需要它：浏览器版是纯静态站点（可放任意托管，甚至 file:// 直接打开），
 * 页面里没有服务端。VS Code 版可以由扩展监听 38912，浏览器版不行——只能反过来：
 * 页面主动连到这个桥，桥再把外部 AI 的请求转给页面。
 *
 * 连接的显式性由配对码保证：桥启动时打印一个 6 位码，用户在页面里输入它才算连上。
 * 任意网页无法自己连进来，也不会拿到用户的选区。
 *
 * 用法：
 *   node <扩展安装目录>/scripts/honeygui-external-bridge.js
 *   # 把打印出来的配对码填到网页版的「连接外部 AI」里
 *
 * 端口用 HONEYGUI_BRIDGE_PORT 覆盖（默认 38913），与 MCP 转发层保持一致。
 * 零依赖：只用 Node 内置模块。
 *
 * 接口：
 *   GET  /health                       桥状态
 *   POST /connect    {code}            页面凭配对码建立会话 → {sessionId}
 *   GET  /events?session=<id>          页面长轮询取请求（25s 无请求返回 204）
 *   POST /reply      {sessionId, requestId, data|error}
 *   POST /disconnect {sessionId}       页面关闭 / 用户点断开
 *   GET  /selection                    给外部 AI（MCP）读选区；带 Origin 头一律拒绝
 */
'use strict';

const http = require('http');
const crypto = require('crypto');

const HOST = '127.0.0.1';
const PORT = Number(process.env.HONEYGUI_BRIDGE_PORT || 38913);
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

const PAIRING_CODE = process.env.HONEYGUI_BRIDGE_CODE
    ? String(process.env.HONEYGUI_BRIDGE_CODE)
    : randomCode();

/** 会话：一个连上来的页面标签页 */
class Session {
    constructor(id, label) {
        this.id = id;
        this.label = label;
        this.connectedAt = Date.now();
        this.lastPollAt = Date.now();
        /** 待页面领取的请求 */
        this.queue = [];
        /** 正在挂着的长轮询 response */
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

/** sessionId → Session */
const sessions = new Map();
let failedAttempts = [];
let requestSeq = 0;

function json(res, statusCode, body, extraHeaders) {
    const text = JSON.stringify(body);
    res.writeHead(statusCode, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(text),
        ...extraHeaders,
    });
    res.end(text);
}

function fail(res, statusCode, code, message) {
    json(res, statusCode, { success: false, error: { code, message } });
}

/**
 * 浏览器请求的 CORS 头。
 * /connect 等端点靠配对码把关，所以允许跨域；/selection 不允许浏览器访问（见 isBrowserRequest）。
 */
function corsHeaders(req) {
    const origin = req.headers.origin;
    return {
        'Access-Control-Allow-Origin': origin || '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type',
        'Access-Control-Max-Age': '600',
        // 预检和真实请求都要带，且不能缓存响应
        Vary: 'Origin',
        'Cache-Control': 'no-store',
    };
}

/** 浏览器发出的请求一定带 Origin（跨站 fetch）。本机 AI 工具的请求没有。 */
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

function pairingLockedOut() {
    const now = Date.now();
    failedAttempts = failedAttempts.filter(at => now - at < FAILED_ATTEMPT_WINDOW_MS);
    return failedAttempts.length >= MAX_FAILED_ATTEMPTS;
}

/** 等一个会话的选区快照：发请求 → 页面取走 → 页面回执 */
async function readSelection(session) {
    const requestId = `selection-${++requestSeq}`;
    const waiting = session.await(requestId, SELECTION_TIMEOUT_MS);
    session.dispatch({ id: requestId, kind: 'selection' });
    return waiting;
}

async function handleRequest(req, res) {
    const url = new URL(req.url || '/', `http://${HOST}:${PORT}`);
    const method = req.method || 'GET';
    const cors = corsHeaders(req);

    // 预检
    if (method === 'OPTIONS') {
        res.writeHead(204, cors);
        res.end();
        return;
    }

    if (isBrowserRequest(req)) {
        // 页面的会话请求都带 Origin；而 AI 侧读选区的接口不接受任何网页调用
        if (url.pathname === '/selection') {
            json(res, 403, {
                success: false,
                error: { code: 'FORBIDDEN', message: 'Requests from web pages are not allowed on this endpoint' },
            }, cors);
            return;
        }
    }

    if (method === 'GET' && url.pathname === '/health') {
        json(res, 200, {
            status: 'ok',
            service: 'HoneyGUI external AI bridge',
            port: PORT,
            sessions: sessions.size,
            connected: sessions.size > 0,
        }, cors);
        return;
    }

    if (method === 'POST' && url.pathname === '/connect') {
        if (pairingLockedOut()) {
            json(res, 429, {
                success: false,
                error: { code: 'TOO_MANY_ATTEMPTS', message: 'Too many wrong pairing codes. Wait a minute and try again.' },
            }, cors);
            return;
        }
        const body = await readBody(req);
        if (String(body.code || '') !== PAIRING_CODE) {
            failedAttempts.push(Date.now());
            json(res, 403, {
                success: false,
                error: { code: 'INVALID_CODE', message: 'Wrong pairing code. It is printed in the terminal running the bridge.' },
            }, cors);
            return;
        }
        const id = crypto.randomUUID();
        const session = new Session(id, typeof body.label === 'string' ? body.label : '');
        sessions.set(id, session);
        console.log(`[bridge] session ${id} connected (${sessions.size} total)`);
        json(res, 200, { success: true, data: { sessionId: id } }, cors);
        return;
    }

    if (method === 'GET' && url.pathname === '/events') {
        const session = sessions.get(url.searchParams.get('session') || '');
        if (!session) {
            json(res, 404, {
                success: false,
                error: { code: 'NOT_CONNECTED', message: 'This session is no longer connected.' },
            }, cors);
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
            json(res, 404, {
                success: false,
                error: { code: 'NOT_CONNECTED', message: 'This session is no longer connected.' },
            }, cors);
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
            console.log(`[bridge] session ${session.id} disconnected (${sessions.size} total)`);
        }
        json(res, 200, { success: true }, cors);
        return;
    }

    if (method === 'GET' && url.pathname === '/selection') {
        if (sessions.size === 0) {
            json(res, 503, {
                success: false,
                error: {
                    code: 'NOT_CONNECTED',
                    message: 'No design session is connected. Open the designer in the browser and connect it to the external AI first.',
                },
            });
            return;
        }
        if (sessions.size > 1) {
            json(res, 409, {
                success: false,
                error: {
                    code: 'AMBIGUOUS_SESSION',
                    message: `${sessions.size} browser sessions are connected. Keep one tab connected and disconnect the others.`,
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
            json(res, 504, {
                success: false,
                error: {
                    code: 'SELECTION_TIMEOUT',
                    message: 'The connected page did not return a selection in time. Is the browser tab still open?',
                },
            });
            return;
        }
        if (result.error) {
            json(res, 500, {
                success: false,
                error: { code: 'SELECTION_FAILED', message: String(result.error) },
            });
            return;
        }
        json(res, 200, { success: true, data: result.data });
        return;
    }

    fail(res, 404, 'NOT_FOUND', `Endpoint ${method} ${url.pathname} not found`);
}

// 定期清掉已关闭的页面（关标签页时不会总是发得出去 /disconnect）
setInterval(() => {
    const now = Date.now();
    for (const [id, session] of sessions) {
        if (now - session.lastPollAt > SESSION_IDLE_MS) {
            session.dispose();
            sessions.delete(id);
            console.log(`[bridge] session ${id} timed out (${sessions.size} total)`);
        }
    }
}, 15000).unref();

const server = http.createServer((req, res) => {
    handleRequest(req, res).catch(error => {
        console.error('[bridge]', error);
        if (!res.headersSent) {
            fail(res, 500, 'INTERNAL_ERROR', error?.message || 'Internal error');
        } else {
            res.end();
        }
    });
});

server.on('error', error => {
    if (error.code === 'EADDRINUSE') {
        console.error(`Port ${PORT} is already in use. Set HONEYGUI_BRIDGE_PORT to a free port (the page and the MCP server must use the same one).`);
    } else {
        console.error('[bridge]', error);
    }
    process.exit(1);
});

server.listen(PORT, HOST, () => {
    console.log('');
    console.log('  HoneyGUI external AI bridge');
    console.log(`  listening on http://${HOST}:${PORT}`);
    console.log('');
    console.log(`  Pairing code: ${PAIRING_CODE}`);
    console.log('');
    console.log('  In the browser designer, open "Connect to External AI" and enter this code.');
    console.log('  Leave this window open; closing it disconnects the page.');
    console.log('');
});

for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => {
        server.close(() => process.exit(0));
    });
}
