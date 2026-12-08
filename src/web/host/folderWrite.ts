/**
 * 往用户选的本地文件夹里写文件（File System Access API）。
 *
 * 为什么要重试：Chrome 写文件是「先写 `<名字>.crswap` 临时文件，`close()` 时再改名成正式文件」。
 * 改名这一步如果被别的程序抢先（杀毒或终端防护软件扫描新建文件、同步盘、索引服务），
 * 临时文件会被删掉或目标被锁住，`close()` 就抛 `InvalidStateError` / `NotFoundError` /
 * `NoModificationAllowedError`，磁盘上留下一个 0 字节的正式文件。实测在一台装有终端防护的
 * 电脑上，198 个文件写到第 57 个时断掉；同一份数据写进浏览器私有文件系统则全部成功，
 * 说明问题在外部程序的干扰，不在写入逻辑。这类干扰是一过性的，重新取句柄再写一次通常就过。
 *
 * 本模块不依赖任何浏览器存储或 UI，便于单测注入假句柄。
 */

/** 单个文件最多写几次（含第一次） */
export const WRITE_ATTEMPTS = 4;

/** 第 n 次重试前等待的毫秒数：给外部程序时间释放文件 */
const RETRY_DELAY_MS = 250;

/** 这些错误名表示「被外部程序打断」，值得重试；其余（无权限、磁盘满）重试也没用 */
const TRANSIENT_WRITE_ERRORS = new Set(['InvalidStateError', 'NotFoundError', 'NoModificationAllowedError']);

/** 写入失败时附带出错文件的相对路径，界面据此告诉用户卡在了哪个文件 */
export class FolderWriteError extends Error {
    constructor(readonly path: string, readonly cause: unknown, readonly written: number) {
        super(`Failed to write ${path}`);
        this.name = 'FolderWriteError';
    }
}

/** 取出真正的浏览器错误（FolderWriteError 包了一层） */
export function underlyingWriteError(error: unknown): unknown {
    return error instanceof FolderWriteError ? error.cause : error;
}

function errorName(error: unknown): string | undefined {
    const name = (error as { name?: unknown } | null)?.name;
    return typeof name === 'string' ? name : undefined;
}

export function isTransientWriteError(error: unknown): boolean {
    const name = errorName(error);
    return name !== undefined && TRANSIENT_WRITE_ERRORS.has(name);
}

/** 用到的那一小部分 File System Access API，写成接口便于单测 */
export interface WritableLike {
    write(data: BufferSource): Promise<void>;
    close(): Promise<void>;
    abort?(reason?: unknown): Promise<void>;
}

export interface FileHandleLike {
    createWritable(): Promise<WritableLike>;
}

export interface DirectoryHandleLike {
    getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<DirectoryHandleLike>;
    getFileHandle(name: string, options?: { create?: boolean }): Promise<FileHandleLike>;
}

export interface WriteFilesOptions {
    /** 单测用：替换等待函数，不真的睡 */
    sleep?: (ms: number) => Promise<void>;
    /** 每写完一个文件回调一次 */
    onProgress?: (written: number, total: number) => void;
}

const defaultSleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/** 逐段取（必要时创建）子目录 */
async function resolveDir(root: DirectoryHandleLike, segments: string[]): Promise<DirectoryHandleLike> {
    let current = root;
    for (const segment of segments) {
        current = await current.getDirectoryHandle(segment, { create: true });
    }
    return current;
}

/**
 * 写一个文件，遇到外部干扰时重新取目录和文件句柄再写。
 *
 * 每次重试都从根目录重新取句柄：上一次的句柄可能就是被打断的那个状态，复用它只会再失败一次。
 */
async function writeOne(
    root: DirectoryHandleLike,
    relPath: string,
    data: Uint8Array,
    sleep: (ms: number) => Promise<void>
): Promise<void> {
    const segments = relPath.split('/').filter(Boolean);
    const baseName = segments.pop();
    if (!baseName) {
        return;
    }
    for (let attempt = 1; ; attempt++) {
        try {
            const dir = await resolveDir(root, segments);
            const fileHandle = await dir.getFileHandle(baseName, { create: true });
            const writable = await fileHandle.createWritable();
            try {
                await writable.write(data as unknown as BufferSource);
                await writable.close();
            } catch (error) {
                // 放弃这次写入，让 Chrome 清掉临时文件，不留半截内容
                await writable.abort?.().catch(() => undefined);
                throw error;
            }
            return;
        } catch (error) {
            if (attempt >= WRITE_ATTEMPTS || !isTransientWriteError(error)) {
                throw error;
            }
            await sleep(RETRY_DELAY_MS * attempt);
        }
    }
}

/**
 * 把一组文件写进目录。任一文件重试用尽仍失败，就抛 FolderWriteError（带文件路径和已写数量），
 * 已经写好的文件保留在磁盘上。
 */
export async function writeFilesToDirectory(
    root: DirectoryHandleLike,
    files: Map<string, Uint8Array>,
    options: WriteFilesOptions = {}
): Promise<void> {
    const sleep = options.sleep ?? defaultSleep;
    let written = 0;
    for (const [relPath, data] of files) {
        try {
            await writeOne(root, relPath, data, sleep);
        } catch (error) {
            throw new FolderWriteError(relPath, error, written);
        }
        written += 1;
        options.onProgress?.(written, files.size);
    }
}
