/**
 * 资源包标识（romfs 根目录 version.txt 的内容）
 *
 * 生成代码时对项目**源资源目录**做一次内容哈希，写进入口文件的 #define；
 * 打包 romfs 时用同一个函数算出同一个值写进 version.txt。
 * 运行时两者不一致，说明板子上的资源包和固件不是同一次生成的。
 *
 * 只依赖文件相对路径与内容，不碰 mtime，也不依赖目录遍历顺序，
 * 保证同一份资源在任何机器、任何次构建上算出的值都相同。
 */
import * as fs from 'fs';
import * as path from 'path';

/** romfs 根目录下的标识文件名 */
export const ROMFS_VERSION_FILE = 'version.txt';

/**
 * 入口文件需要记录的资源标识。
 * 无分组项目只有 rootId；声明了 resourceGroups 的项目各分组一份（根资源此时不参与转换）。
 */
export interface AssetVersionInfo {
    rootId?: string;
    groupIds?: Record<string, string>;
}

/** 两条 lane 的 FNV-1a 32 参数，拼成 64 位标识 */
const FNV_PRIME = 0x01000193;
const SEED_A = 0x811c9dc5;
const SEED_B = 0x3b9aca07;

interface CachedFileHash {
    size: number;
    mtimeMs: number;
    a: number;
    b: number;
}

/**
 * 进程内按 (size, mtime) 复用单个文件的哈希。
 * 「保存后自动生成」每次都会走这条路，不能每次都把几十 MB 资源重读一遍。
 */
const fileHashCache = new Map<string, CachedFileHash>();

/** 流式哈希：把「相对路径 + 文件哈希」按排序后的顺序累加 */
class AssetHasher {
    private a = SEED_A;
    private b = SEED_B;

    byte(value: number): void {
        this.a = Math.imul(this.a ^ value, FNV_PRIME) >>> 0;
        this.b = Math.imul(this.b ^ value, FNV_PRIME) >>> 0;
    }

    bytes(data: Uint8Array): void {
        for (let i = 0; i < data.length; i++) {
            this.byte(data[i]);
        }
    }

    text(value: string): void {
        // 用 TextEncoder 而不是 Buffer：浏览器构建里 Buffer 靠 webpack 别名提供，
        // 这里没必要为此多一层依赖
        this.bytes(new TextEncoder().encode(value));
    }

    word(value: number): void {
        const v = value >>> 0;
        this.byte(v & 0xff);
        this.byte((v >>> 8) & 0xff);
        this.byte((v >>> 16) & 0xff);
        this.byte((v >>> 24) & 0xff);
    }

    state(): [number, number] {
        return [this.a, this.b];
    }

    digest(): string {
        return hex8(this.a) + hex8(this.b);
    }
}

function hex8(value: number): string {
    return (value >>> 0).toString(16).padStart(8, '0');
}

function hashFile(fullPath: string, size: number, mtimeMs: number): CachedFileHash {
    const cached = fileHashCache.get(fullPath);
    if (cached && cached.size === size && cached.mtimeMs === mtimeMs) {
        return cached;
    }

    const hasher = new AssetHasher();
    hasher.bytes(new Uint8Array(fs.readFileSync(fullPath)));
    const [a, b] = hasher.state();
    const entry: CachedFileHash = { size, mtimeMs, a, b };
    fileHashCache.set(fullPath, entry);
    return entry;
}

/** 递归收集目录下的文件，返回以 '/' 分隔的相对路径（已排序） */
function listRelativePaths(rootDir: string): string[] {
    const result: string[] = [];

    const walk = (dir: string, rel: string): void => {
        for (const name of fs.readdirSync(dir)) {
            const full = path.join(dir, name);
            const relPath = rel ? `${rel}/${name}` : name;
            if (fs.statSync(full).isDirectory()) {
                walk(full, relPath);
            } else {
                result.push(relPath);
            }
        }
    };

    walk(rootDir, '');
    // 排序后才是稳定的：readdir 的顺序由文件系统决定
    return result.sort();
}

/**
 * 计算一个资源根的内容标识。
 *
 * @param rootDir 源资源目录（不是 build/assets 里转换后的产物）
 * @returns 16 位十六进制标识；目录不存在时返回 undefined，调用方据此跳过该挂载点的校验
 */
export function computeAssetId(rootDir: string): string | undefined {
    if (!rootDir || !fs.existsSync(rootDir) || !fs.statSync(rootDir).isDirectory()) {
        return undefined;
    }

    const hasher = new AssetHasher();
    for (const relPath of listRelativePaths(rootDir)) {
        const fullPath = path.join(rootDir, relPath);
        const stat = fs.statSync(fullPath);
        const fileHash = hashFile(fullPath, stat.size, stat.mtimeMs);
        hasher.text(relPath);
        hasher.byte(0);
        hasher.word(fileHash.a);
        hasher.word(fileHash.b);
    }
    return hasher.digest();
}

/** version.txt 的内容：单行标识 + 换行（运行时读入后会去掉行尾空白） */
export function formatVersionFile(assetId: string): string {
    return `${assetId}\n`;
}

/** 只用于测试：清掉进程内缓存 */
export function clearAssetIdCache(): void {
    fileHashCache.clear();
}
