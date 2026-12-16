/**
 * DSH 远程工作区：工程文件来自本机 127.0.0.1 上的 HoneyGUI 宿主服务
 *
 * 浏览器版原本两种来源（IndexedDB / File System Access 目录）。DSH 插件把工程目录
 * 交给一个本机 HTTP 服务托管，页面用这个模块把文件灌进内存文件系统，并订阅变更：
 *
 *   GET  /api/project?ws=      全量快照（跳过 build/ 等）
 *   GET  /api/file?ws=&path=   单个文件
 *   POST /api/files?ws=        回写
 *   GET  /api/events?ws=       SSE：外部程序（如对话里的 agent）改了文件
 *
 * 页面和 API 同源（都由该服务提供），因此不需要 CORS，也不依赖 VS Code。
 */
import * as path from 'path';
import * as fs from '../shims/fs';
import { vfs } from '../shims/fs';
import { t } from '../../webview/i18n';

interface RemoteFile {
    path: string;
    base64: string;
}

interface RemoteSnapshot {
    ok: boolean;
    root: string;
    name: string;
    files: RemoteFile[];
}

/** 本机服务出错时的结构化错误体 */
interface RemoteError {
    ok: false;
    error?: { code?: string; message?: string };
}

function decodeBase64(base64: string): Uint8Array {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
}

export function encodeBase64(data: Uint8Array): string {
    let binary = '';
    const chunk = 0x8000;
    for (let i = 0; i < data.length; i += chunk) {
        binary += String.fromCharCode(...data.subarray(i, i + chunk));
    }
    return btoa(binary);
}

async function readJson<T>(url: string, init?: RequestInit): Promise<T> {
    const response = await fetch(url, { cache: 'no-store', ...init });
    const text = await response.text();
    let body: unknown;
    try {
        body = JSON.parse(text);
    } catch {
        throw new Error(`HoneyGUI 宿主返回了非 JSON 响应（${response.status}）`);
    }
    if (!response.ok) {
        const error = (body as RemoteError)?.error;
        throw new Error(error?.message || `HoneyGUI 宿主请求失败（${response.status}）`);
    }
    return body as T;
}

/** 把快照灌进内存文件系统；同一工程路径重复打开时先清空 */
export async function loadRemoteProject(ws: string, root: string): Promise<void> {
    let snapshot: RemoteSnapshot;
    try {
        snapshot = await readJson<RemoteSnapshot>(`/api/project?ws=${encodeURIComponent(ws)}`);
    } catch (error) {
        // 工程目录被删了（或不再含 project.json）：宿主回 NO_WORKSPACE，换成用户看得懂的话
        if (error instanceof Error && /ws must be an existing project directory/.test(error.message)) {
            throw new Error(t('The project folder no longer exists: {0}', ws));
        }
        throw error;
    }
    if (!snapshot.ok) {
        throw new Error('HoneyGUI 宿主拒绝打开该工程');
    }
    fs.rmSync(root, { recursive: true, force: true });
    fs.mkdirSync(root, { recursive: true });
    const entries: Array<[string, Uint8Array]> = snapshot.files.map(file => [
        path.posix.join(root, file.path),
        decodeBase64(file.base64),
    ]);
    vfs.load(entries);
}

/** 把内存文件系统里这些相对路径的最终状态写回工程目录 */
export async function pushRemoteFiles(ws: string, root: string, paths: string[]): Promise<void> {
    const files: RemoteFile[] = [];
    const deleted: string[] = [];
    for (const relative of paths) {
        const absolute = path.posix.join(root, relative);
        const data = vfs.readBytes(absolute);
        if (data) {
            files.push({ path: relative, base64: encodeBase64(data) });
        } else if (!vfs.isDirectory(absolute)) {
            deleted.push(relative);
        }
    }
    if (files.length === 0 && deleted.length === 0) {
        return;
    }
    await readJson(`/api/files?ws=${encodeURIComponent(ws)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ files, deleted }),
    });
}

export interface RemoteWatcherOptions {
    /** 写入外部改动时用的守卫：期间广播的变化不回写，避免来回打架 */
    applyExternal(write: () => void): void;
    onExternalChange(absolutePaths: string[]): void;
}

/**
 * 订阅宿主的 SSE 变更流。agent 在对话里改完 HML，这里把新内容写进内存文件系统，
 * 设计器的文件监听（shims/fs 的 onChange）随后触发画布重载。
 */
export class RemoteWatcher {
    private source: EventSource | undefined;
    private disposed = false;
    private pending = Promise.resolve();

    constructor(
        private readonly ws: string,
        private readonly root: string,
        private readonly options: RemoteWatcherOptions,
    ) {}

    start(): void {
        // 排障/截图用：?nosse=1 不开长连接，页面加载即可结束
        if (globalThis.location?.search.includes('nosse=1')) {
            return;
        }
        this.source = new EventSource(`/api/events?ws=${encodeURIComponent(this.ws)}`);
        this.source.onmessage = event => {
            let paths: string[] = [];
            try {
                paths = JSON.parse(event.data)?.paths ?? [];
            } catch {
                return;
            }
            if (paths.length > 0) {
                this.pending = this.pending.then(() => this.apply(paths)).catch(error => {
                    console.warn('[RemoteWatcher] apply failed:', error);
                });
            }
        };
    }

    dispose(): void {
        this.disposed = true;
        this.source?.close();
        this.source = undefined;
    }

    private async apply(paths: string[]): Promise<void> {
        if (this.disposed) {
            return;
        }
        const changed: string[] = [];
        for (const relative of paths) {
            const absolute = path.posix.join(this.root, relative);
            let body: { ok: boolean; base64?: string };
            try {
                body = await readJson(`/api/file?ws=${encodeURIComponent(this.ws)}&path=${encodeURIComponent(relative)}`);
            } catch {
                // 文件被删：内存里也删掉
                this.options.applyExternal(() => fs.rmSync(absolute, { force: true }));
                changed.push(absolute);
                continue;
            }
            if (!body.ok || body.base64 === undefined) {
                continue;
            }
            const data = decodeBase64(body.base64);
            this.options.applyExternal(() => {
                fs.mkdirSync(path.posix.dirname(absolute), { recursive: true });
                fs.writeFileSync(absolute, data);
            });
            changed.push(absolute);
        }
        if (changed.length > 0 && !this.disposed) {
            this.options.onExternalChange(changed);
        }
    }
}
