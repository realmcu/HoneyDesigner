/**
 * 浏览器版：把当前设计会话连接给本机的外部 AI
 *
 * 网页版是纯静态站点，没有服务端可以监听端口，所以连接方向反过来：页面主动连到
 * 本机的会话桥（随 honeydesigner-mcp 启动，见 scripts/honeydesigner-bridge.js），由桥把外部 AI 的
 * 请求转进来。配对码由 AI 转告用户，用户手填——这就是「显式连接」。
 *
 * 页面只负责「被问到就回答」：桥发来 selection 请求，这里读设计器的实时选区回过去。
 * 与 VS Code 版走同一个 DesignerPanel.requestSelection()，快照结构完全一致。
 */
import { DesignerPanel } from '../../designer/DesignerPanel';

/** 与 MCP 转发层、桥脚本共用的默认端口 */
export const DEFAULT_BRIDGE_PORT = 38913;

export type BridgeState = 'disconnected' | 'connecting' | 'connected';

/** 长轮询无请求时桥返回 204，随即再挂一次；网络抖动时稍等再试 */
const RETRY_DELAY_MS = 3000;
/** 连续失败这么多次就认为桥没了 */
const MAX_CONSECUTIVE_FAILURES = 2;

interface BridgeRequest {
    id: string;
    kind: string;
}

function endpoint(port: number, path: string): string {
    return `http://127.0.0.1:${port}${path}`;
}

class ExternalBridgeClient {
    private state: BridgeState = 'disconnected';
    private sessionId: string | null = null;
    private port = DEFAULT_BRIDGE_PORT;
    /** 页面关闭时用来发断开通知 */
    private label = '';
    private readonly listeners = new Set<(state: BridgeState) => void>();

    getState(): BridgeState {
        return this.state;
    }

    onStateChange(listener: (state: BridgeState) => void): () => void {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    }

    private setState(state: BridgeState): void {
        if (this.state === state) {
            return;
        }
        this.state = state;
        for (const listener of this.listeners) {
            listener(state);
        }
    }

    /**
     * 连到本机桥。配对码错误 / 桥没启动都会抛出带可读原因的 Error。
     */
    async connect(code: string, port = DEFAULT_BRIDGE_PORT, label = ''): Promise<void> {
        if (this.state === 'connected') {
            return;
        }
        this.setState('connecting');
        this.port = port;
        this.label = label;

        let response: Response;
        try {
            response = await fetch(endpoint(port, '/connect'), {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ code, label }),
            });
        } catch {
            this.setState('disconnected');
            throw new Error('BRIDGE_UNREACHABLE');
        }

        const body = await response.json().catch(() => undefined);
        if (!response.ok || !body?.data?.sessionId) {
            this.setState('disconnected');
            throw new Error(body?.error?.code || 'CONNECT_FAILED');
        }

        this.sessionId = body.data.sessionId as string;
        this.setState('connected');
        void this.poll();
    }

    /** 用户点断开，或页面卸载 */
    async disconnect(): Promise<void> {
        const sessionId = this.sessionId;
        this.sessionId = null;
        this.setState('disconnected');
        if (!sessionId) {
            return;
        }
        try {
            await fetch(endpoint(this.port, '/disconnect'), {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ sessionId }),
            });
        } catch {
            // 桥已经退了也无所谓：会话随连接消失
        }
    }

    /** 页面卸载时用 sendBeacon：fetch 会被浏览器取消 */
    disconnectOnUnload(): void {
        const sessionId = this.sessionId;
        if (!sessionId || typeof navigator.sendBeacon !== 'function') {
            return;
        }
        this.sessionId = null;
        this.setState('disconnected');
        navigator.sendBeacon(
            endpoint(this.port, '/disconnect'),
            new Blob([JSON.stringify({ sessionId })], { type: 'application/json' }),
        );
    }

    /** 长轮询循环：拿到请求就回，没请求就再挂一次 */
    private async poll(): Promise<void> {
        let failures = 0;
        while (this.sessionId) {
            const sessionId = this.sessionId;
            let response: Response;
            try {
                response = await fetch(endpoint(this.port, `/events?session=${encodeURIComponent(sessionId)}`));
            } catch {
                failures++;
                if (failures >= MAX_CONSECUTIVE_FAILURES) {
                    this.sessionId = null;
                    this.setState('disconnected');
                    return;
                }
                await new Promise(resolve => setTimeout(resolve, RETRY_DELAY_MS));
                continue;
            }

            // 会话已失效（桥重启 / 页面被踢）：不再重试
            if (response.status === 404) {
                this.sessionId = null;
                this.setState('disconnected');
                return;
            }
            if (response.status === 204 || !response.ok) {
                failures = 0;
                if (!response.ok) {
                    failures++;
                    if (failures >= MAX_CONSECUTIVE_FAILURES) {
                        this.sessionId = null;
                        this.setState('disconnected');
                        return;
                    }
                    await new Promise(resolve => setTimeout(resolve, RETRY_DELAY_MS));
                }
                continue;
            }

            failures = 0;
            const body = await response.json().catch(() => undefined);
            const request = body?.data?.request as BridgeRequest | undefined;
            if (request) {
                await this.serve(request, sessionId);
            }
        }
    }

    /** 应答一条请求：目前只有 selection */
    private async serve(request: BridgeRequest, sessionId: string): Promise<void> {
        let payload: Record<string, unknown>;
        if (request.kind === 'selection') {
            const panel = DesignerPanel.getActivePanel();
            if (!panel) {
                payload = { error: 'No designer page is open in this tab.' };
            } else {
                try {
                    payload = { data: await panel.requestSelection() };
                } catch (error) {
                    payload = { error: error instanceof Error ? error.message : String(error) };
                }
            }
        } else {
            payload = { error: `Unknown request kind: ${request.kind}` };
        }

        try {
            await fetch(endpoint(this.port, '/reply'), {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ sessionId, requestId: request.id, ...payload }),
            });
        } catch {
            // 回执发不出去说明桥没了，下一轮轮询会把它标成断开
        }
    }
}

/** 单例：一个页面标签页最多连一个会话（多标签页由桥拒绝并以 AMBIGUOUS_SESSION 报错） */
export const externalBridge = new ExternalBridgeClient();
