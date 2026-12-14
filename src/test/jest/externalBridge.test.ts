/**
 * 浏览器版会话桥（scripts/honeygui-external-bridge.js）的协议回归。
 *
 * 起一个真实的桥子进程，用 fetch 分别扮演「网页」和「外部 AI」，跑一遍：
 * 未连接 → 配对码错 → 连上 → 长轮询取请求并回执 → 断开 → 多标签页歧义。
 * 这几条正是第一期验收里「断开后明确报未连接」「多标签页只读已连接的会话」的底层保证。
 */
import { spawn, ChildProcess } from 'child_process';
import * as path from 'path';

const PORT = 38993;
const CODE = '123456';
const BASE = `http://127.0.0.1:${PORT}`;
const BRIDGE = path.resolve(__dirname, '../../../scripts/honeygui-external-bridge.js');

let bridge: ChildProcess | undefined;

const post = (route: string, body: unknown): Promise<{ status: number; body: any }> =>
  fetch(`${BASE}${route}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }).then(async response => ({ status: response.status, body: await response.json() }));

const readSelection = (headers: Record<string, string> = {}): Promise<{ status: number; body: any }> =>
  fetch(`${BASE}/selection`, { headers }).then(async response => ({ status: response.status, body: await response.json() }));

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

beforeAll(async () => {
  bridge = spawn(process.execPath, [BRIDGE], {
    env: { ...process.env, HONEYGUI_BRIDGE_PORT: String(PORT), HONEYGUI_BRIDGE_CODE: CODE },
    stdio: 'ignore',
  });
  // 等端口起来
  for (let attempt = 0; attempt < 50; attempt++) {
    try {
      const response = await fetch(`${BASE}/health`);
      if (response.ok) {
        return;
      }
    } catch {
      // 还没监听，继续等
    }
    await sleep(100);
  }
  throw new Error('bridge did not start');
});

afterAll(() => {
  bridge?.kill();
});

describe('external AI bridge', () => {
  it('没有会话时明确报 NOT_CONNECTED', async () => {
    const result = await readSelection();
    expect(result.status).toBe(503);
    expect(result.body.error.code).toBe('NOT_CONNECTED');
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

    const selection = await readSelection();
    expect(selection.status).toBe(200);
    expect(selection.body.data.selected).toEqual(['ring_hr']);
    await polling;

    // 网页（带 Origin）不能直接读选区
    const fromPage = await readSelection({ Origin: 'http://example.test' });
    expect(fromPage.status).toBe(403);

    await post('/disconnect', { sessionId });
    const afterDisconnect = await readSelection();
    expect(afterDisconnect.status).toBe(503);
    expect(afterDisconnect.body.error.code).toBe('NOT_CONNECTED');
  });

  it('多个标签页连着时报 AMBIGUOUS_SESSION', async () => {
    const first = await post('/connect', { code: CODE });
    const second = await post('/connect', { code: CODE });

    const result = await readSelection();
    expect(result.status).toBe(409);
    expect(result.body.error.code).toBe('AMBIGUOUS_SESSION');

    await post('/disconnect', { sessionId: first.body.data.sessionId });
    await post('/disconnect', { sessionId: second.body.data.sessionId });
  });
});
