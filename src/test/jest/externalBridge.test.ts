/**
 * 浏览器版会话桥（scripts/honeydesigner-bridge.js）的协议回归。
 *
 * 用 startBridge() 起一个真实的 HTTP 服务，用 fetch 分别扮演「网页」和「外部 AI」，跑一遍：
 * 未连接 → 配对码错 → 连上 → 长轮询取请求并回执 → 断开 → 多标签页歧义。
 * 另外守住两道门：配对码与选区只给本机工具（拒绝带 Origin 的请求、拒绝伪造 Host）。
 */
import * as http from 'http';

const { startBridge } = require('../../../scripts/honeydesigner-bridge.js');

const PORT = 38993;
const CODE = '123456';
const BASE = `http://127.0.0.1:${PORT}`;

let bridge: { close: () => Promise<void> } | undefined;

const post = (route: string, body: unknown): Promise<{ status: number; body: any }> =>
  fetch(`${BASE}${route}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }).then(async response => ({ status: response.status, body: await response.json() }));

const getJson = (route: string, headers: Record<string, string> = {}): Promise<{ status: number; body: any }> =>
  fetch(`${BASE}${route}`, { headers }).then(async response => ({ status: response.status, body: await response.json() }));

/** fetch 不让改 Host 头，用 http 模块发一个伪造 Host 的请求 */
const getWithHost = (route: string, host: string): Promise<number> =>
  new Promise((resolve, reject) => {
    const request = http.request({ host: '127.0.0.1', port: PORT, path: route, headers: { Host: host } }, response => {
      response.resume();
      resolve(response.statusCode || 0);
    });
    request.on('error', reject);
    request.end();
  });

beforeAll(async () => {
  bridge = await startBridge({ port: PORT, code: CODE });
});

afterAll(async () => {
  await bridge?.close();
});

describe('external AI bridge', () => {
  it('没有会话时明确报 NOT_CONNECTED', async () => {
    const result = await getJson('/selection');
    expect(result.status).toBe(503);
    expect(result.body.error.code).toBe('NOT_CONNECTED');
  });

  it('本机工具能读到配对码，网页读不到', async () => {
    const local = await getJson('/pairing');
    expect(local.body.data.code).toBe(CODE);

    const fromPage = await getJson('/pairing', { Origin: 'http://example.test' });
    expect(fromPage.status).toBe(403);
  });

  it('伪造 Host 的请求（DNS 重绑定）一律拒绝', async () => {
    expect(await getWithHost('/pairing', 'evil.example:38993')).toBe(403);
    expect(await getWithHost('/selection', 'evil.example:38993')).toBe(403);
  });

  it('配对码错误时拒绝连接', async () => {
    const result = await post('/connect', { code: '000000' });
    expect(result.status).toBe(403);
    expect(result.body.error.code).toBe('INVALID_CODE');
  });

  it('连上后能读到页面回的选区；断开后回到未连接', async () => {
    const connected = await post('/connect', { code: CODE });
    const sessionId = connected.body.data.sessionId;
    expect(typeof sessionId).toBe('string');

    // 页面侧：长轮询取请求，读到就回执
    let served = 0;
    const polling = (async () => {
      while (served < 1) {
        const response = await fetch(`${BASE}/events?session=${sessionId}`);
        if (response.status === 204 || !response.ok) {
          continue;
        }
        const body = await response.json();
        served++;
        await post('/reply', {
          sessionId,
          requestId: body.data.request.id,
          data: { source: 'web', selected: ['ring_hr'] },
        });
      }
    })();

    const selection = await getJson('/selection');
    expect(selection.status).toBe(200);
    expect(selection.body.data.selected).toEqual(['ring_hr']);
    await polling;

    // 网页（带 Origin）不能直接读选区
    const fromPage = await getJson('/selection', { Origin: 'http://example.test' });
    expect(fromPage.status).toBe(403);

    await post('/disconnect', { sessionId });
    const afterDisconnect = await getJson('/selection');
    expect(afterDisconnect.status).toBe(503);
    expect(afterDisconnect.body.error.code).toBe('NOT_CONNECTED');
  });

  it('多个标签页连着时报 AMBIGUOUS_SESSION', async () => {
    const first = await post('/connect', { code: CODE });
    const second = await post('/connect', { code: CODE });

    const result = await getJson('/selection');
    expect(result.status).toBe(409);
    expect(result.body.error.code).toBe('AMBIGUOUS_SESSION');

    await post('/disconnect', { sessionId: first.body.data.sessionId });
    await post('/disconnect', { sessionId: second.body.data.sessionId });
  });

  it('端口被占时启动失败（MCP 据此改用已有的桥）', async () => {
    await expect(startBridge({ port: PORT })).rejects.toMatchObject({ code: 'EADDRINUSE' });
  });
});
