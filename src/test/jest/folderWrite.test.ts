/**
 * 本地文件夹写入的重试逻辑。
 *
 * 真实故障：在装有终端防护软件的电脑上，198 个文件写到第 57 个时 `close()` 抛 InvalidStateError，
 * 磁盘上留下一个 0 字节文件。这里用假句柄复现「前几次被打断、之后恢复」和「一直失败」两种情况。
 */
import {
    DirectoryHandleLike,
    FileHandleLike,
    FolderWriteError,
    WRITE_ATTEMPTS,
    WritableLike,
    isTransientWriteError,
    underlyingWriteError,
    writeFilesToDirectory,
} from '../../web/host/folderWrite';

function domError(name: string): Error {
    const error = new Error(name);
    error.name = name;
    return error;
}

/**
 * 内存里的目录树。failures 指定某个路径前 n 次 close() 抛哪种错误，用来模拟外部程序打断写入。
 */
class FakeDir implements DirectoryHandleLike {
    readonly files = new Map<string, Uint8Array>();
    readonly dirs = new Map<string, FakeDir>();
    closeCalls = 0;
    aborts = 0;

    constructor(
        private readonly prefix = '',
        private readonly failures: Map<string, { remaining: number; name: string }> = new Map(),
        private readonly root?: FakeDir
    ) {}

    private get top(): FakeDir {
        return this.root ?? this;
    }

    async getDirectoryHandle(name: string): Promise<DirectoryHandleLike> {
        let dir = this.dirs.get(name);
        if (!dir) {
            dir = new FakeDir(`${this.prefix}${name}/`, this.failures, this.top);
            this.dirs.set(name, dir);
        }
        return dir;
    }

    async getFileHandle(name: string): Promise<FileHandleLike> {
        const full = `${this.prefix}${name}`;
        return {
            createWritable: async (): Promise<WritableLike> => {
                let pending: Uint8Array | undefined;
                return {
                    write: async data => { pending = data as Uint8Array; },
                    close: async () => {
                        this.top.closeCalls++;
                        const failure = this.failures.get(full);
                        if (failure && failure.remaining > 0) {
                            failure.remaining--;
                            throw domError(failure.name);
                        }
                        this.files.set(name, pending ?? new Uint8Array());
                    },
                    abort: async () => { this.top.aborts++; },
                };
            },
        };
    }

    /** 按相对路径取写入的内容 */
    read(relPath: string): Uint8Array | undefined {
        const parts = relPath.split('/');
        const base = parts.pop()!;
        const dir = parts.reduce<FakeDir | undefined>((current, part) => current?.dirs.get(part), this);
        return dir?.files.get(base);
    }
}

const noSleep = async () => undefined;

function bytes(text: string): Uint8Array {
    return new TextEncoder().encode(text);
}

describe('writeFilesToDirectory', () => {
    it('写入全部文件并建好子目录', async () => {
        const root = new FakeDir();
        const files = new Map([
            ['project.json', bytes('{}')],
            ['ui/Main.hml', bytes('<hml/>')],
            ['assets/a/b.png', bytes('png')],
        ]);
        await writeFilesToDirectory(root, files, { sleep: noSleep });
        expect(root.read('project.json')).toEqual(bytes('{}'));
        expect(root.read('ui/Main.hml')).toEqual(bytes('<hml/>'));
        expect(root.read('assets/a/b.png')).toEqual(bytes('png'));
    });

    it('被外部程序打断几次后重试成功', async () => {
        const failures = new Map([['assets/dail_pointer.png', { remaining: 2, name: 'InvalidStateError' }]]);
        const root = new FakeDir('', failures);
        const files = new Map([
            ['assets/connect_line.png', bytes('a')],
            ['assets/dail_pointer.png', bytes('b')],
            ['assets/dail_power.png', bytes('c')],
        ]);
        await writeFilesToDirectory(root, files, { sleep: noSleep });
        expect(root.read('assets/dail_pointer.png')).toEqual(bytes('b'));
        expect(root.read('assets/dail_power.png')).toEqual(bytes('c'));
        // 被打断的两次都放弃了临时文件，不留半截内容
        expect(root.aborts).toBe(2);
    });

    it('NotFoundError 与 NoModificationAllowedError 同样重试', async () => {
        for (const name of ['NotFoundError', 'NoModificationAllowedError']) {
            const root = new FakeDir('', new Map([['x.bin', { remaining: 1, name }]]));
            await writeFilesToDirectory(root, new Map([['x.bin', bytes('ok')]]), { sleep: noSleep });
            expect(root.read('x.bin')).toEqual(bytes('ok'));
        }
    });

    it('重试用尽后报出卡住的文件和已写数量', async () => {
        const root = new FakeDir('', new Map([['b.txt', { remaining: 99, name: 'InvalidStateError' }]]));
        const files = new Map([['a.txt', bytes('1')], ['b.txt', bytes('2')], ['c.txt', bytes('3')]]);
        const error = await writeFilesToDirectory(root, files, { sleep: noSleep }).catch(e => e);
        expect(error).toBeInstanceOf(FolderWriteError);
        expect(error.path).toBe('b.txt');
        expect(error.written).toBe(1);
        expect((underlyingWriteError(error) as Error).name).toBe('InvalidStateError');
        // a 写一次成功 + b 尝试 WRITE_ATTEMPTS 次；c 没有开始
        expect(root.closeCalls).toBe(1 + WRITE_ATTEMPTS);
        expect(root.read('a.txt')).toEqual(bytes('1'));
        expect(root.read('c.txt')).toBeUndefined();
    });

    it('无权限、磁盘满等非一过性错误不重试', async () => {
        const root = new FakeDir('', new Map([['a.txt', { remaining: 99, name: 'NotAllowedError' }]]));
        const error = await writeFilesToDirectory(root, new Map([['a.txt', bytes('1')]]), { sleep: noSleep }).catch(e => e);
        expect(error).toBeInstanceOf(FolderWriteError);
        expect(root.closeCalls).toBe(1);
    });

    it('重试之间逐次加长等待', async () => {
        const waits: number[] = [];
        const root = new FakeDir('', new Map([['a.txt', { remaining: 3, name: 'InvalidStateError' }]]));
        await writeFilesToDirectory(root, new Map([['a.txt', bytes('1')]]), {
            sleep: async ms => { waits.push(ms); },
        });
        expect(waits).toEqual([250, 500, 750]);
    });

    it('上报进度', async () => {
        const progress: Array<[number, number]> = [];
        const root = new FakeDir();
        await writeFilesToDirectory(root, new Map([['a', bytes('1')], ['b', bytes('2')]]), {
            sleep: noSleep,
            onProgress: (done, total) => progress.push([done, total]),
        });
        expect(progress).toEqual([[1, 2], [2, 2]]);
    });
});

describe('isTransientWriteError', () => {
    it('只认被外部打断的三类错误', () => {
        expect(isTransientWriteError(domError('InvalidStateError'))).toBe(true);
        expect(isTransientWriteError(domError('NotFoundError'))).toBe(true);
        expect(isTransientWriteError(domError('NoModificationAllowedError'))).toBe(true);
        expect(isTransientWriteError(domError('NotAllowedError'))).toBe(false);
        expect(isTransientWriteError(domError('QuotaExceededError'))).toBe(false);
        expect(isTransientWriteError(new Error('plain'))).toBe(false);
        expect(isTransientWriteError(undefined)).toBe(false);
    });
});
