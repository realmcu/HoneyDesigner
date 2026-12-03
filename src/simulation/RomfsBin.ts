/**
 * romfs 二进制镜像生成（HoneyGUI mkromfs 算法的 TypeScript 实现）
 *
 * 与 C 模式（RomfsC.ts）共用同一棵树与排序规则，额外产出：
 * - ramfs 镜像本体：boot 时按基地址挂载，或由 UART 下载烧到 flash
 * - ui_resource.h：文件名 → 资源地址的宏，仿真器与真机各用一套基址表达式
 *
 * 纯函数，不依赖 fs / path，输入是「相对路径 → 文件内容」的映射。
 */
import {
    buildRomfsTree,
    isRomfsAlnum,
    isRomfsFolder,
    RomfsFile,
    RomfsFolderNode,
    RomfsNode,
} from './RomfsC';

/** struct romfs_dirent { uint32 type; uint32 name; uint32 data; uint32 size; } */
const DIRENT_SIZE = 16;
const DIRENT_FILE = 0;
const DIRENT_DIR = 1;
/** 目录项名字（含结尾 \0）按 4 字节对齐 */
const ALIGNMENT_4 = 4;
/** 文件数据按 64 字节对齐，与 Python 脚本的 (data_addr + 8) % 64 判定一致 */
const ALIGNMENT_64 = 64;

export interface RomfsImage {
    /** 二进制镜像，供烧屏/下载 */
    bin: Uint8Array;
    /** ui_resource.h 内容 */
    header: string;
}

interface ResourceDefines {
    /** 整个镜像的基地址：宏里 resource_root + offset 的 offset 由它算出 */
    baseAddr: number;
    ifDefs: string[];
    elseDefs: string[];
}

const encoder = new TextEncoder();

function concat(chunks: Uint8Array[]): Uint8Array {
    let total = 0;
    for (const chunk of chunks) {
        total += chunk.length;
    }
    const out = new Uint8Array(total);
    let at = 0;
    for (const chunk of chunks) {
        out.set(chunk, at);
        at += chunk.length;
    }
    return out;
}

function hex8(value: number): string {
    return value.toString(16).padStart(8, '0');
}

/** 目录项名字：UTF-8 + 结尾 \0，再补到 4 字节对齐（至少一个 \0，与 Python 一致） */
function binName(name: string): Uint8Array {
    const raw = encoder.encode(name);
    const length = raw.length + 1;
    const padded = length + (length % ALIGNMENT_4 === 0 ? 0 : ALIGNMENT_4 - length % ALIGNMENT_4);
    const out = new Uint8Array(padded);
    out.set(raw, 0);
    return out;
}

function dirent(type: number, nameAddr: number, dataAddr: number, size: number): Uint8Array {
    const out = new Uint8Array(DIRENT_SIZE);
    const view = new DataView(out.buffer);
    view.setUint32(0, type, true);
    view.setUint32(4, nameAddr, true);
    view.setUint32(8, dataAddr, true);
    view.setUint32(12, size, true);
    return out;
}

/**
 * 宏名：非字母数字变下划线，首字符是数字则加 F_ 前缀，整体大写。
 * 与 Python 一致，只取文件名本身（不含目录层级）。
 */
function resourceMacroName(name: string): string {
    const base = Array.from(name).map(ch => (isRomfsAlnum(ch) ? ch : '_')).join('');
    return (base && !/^\p{N}/u.test(base) ? base : 'F_' + base).toUpperCase();
}

function entrySize(node: RomfsNode): number {
    return isRomfsFolder(node) ? node.children.length : node.data.length;
}

/**
 * 一个目录的二进制内容：先是全部 dirent（16 字节 × 子项数），再按顺序是名字与数据。
 * 目录自身不重复写名字——名字由父目录的 dirent 指向。
 */
function folderBin(folder: RomfsFolderNode, direntAddr: number, defs: ResourceDefines): Uint8Array {
    const dirents: Uint8Array[] = [];
    const payload: Uint8Array[] = [];
    let virtualLength = direntAddr + DIRENT_SIZE * folder.children.length;

    for (const child of folder.children) {
        const isDir = isRomfsFolder(child);
        const name = binName(child.name);
        const nameAddr = virtualLength;
        virtualLength += name.length;
        let dataAddr = virtualLength;
        let data: Uint8Array;

        if (isDir) {
            data = folderBin(child, dataAddr, defs);
        } else {
            const misaligned = (dataAddr + 8) % ALIGNMENT_64;
            const padding = misaligned === 0 ? 0 : ALIGNMENT_64 - misaligned;
            dataAddr += padding;
            // 仿真器里资源整体基址是运行时变量，绝对地址版给真机用
            const macro = resourceMacroName(child.name).padEnd(40);
            defs.ifDefs.push(`#define   ${macro} (void *)(resource_root + 0x${hex8(dataAddr - defs.baseAddr)})`);
            defs.elseDefs.push(`#define   ${macro} (void *)(0x${hex8(dataAddr)})`);
            data = padding > 0 ? concat([new Uint8Array(padding), (child as RomfsFile).data]) : (child as RomfsFile).data;
        }

        virtualLength += data.length;
        dirents.push(dirent(isDir ? DIRENT_DIR : DIRENT_FILE, nameAddr, dataAddr, entrySize(child)));
        payload.push(name, data);
    }

    return concat([...dirents, ...payload]);
}

/**
 * 生成 romfs 二进制镜像与 ui_resource.h。
 * @param files     资源目录下的文件（键为相对路径，使用 '/' 分隔）
 * @param baseAddr  镜像基地址，如 0x704D1400
 */
export function generateRomfsBin(files: Map<string, Uint8Array>, baseAddr: number): RomfsImage {
    const tree = buildRomfsTree(files);
    const defs: ResourceDefines = { baseAddr, ifDefs: [], elseDefs: [] };

    // 根目录项：名字固定为 "/"，紧跟 4 字节对齐的一串 \0
    const rootName = binName('/');
    const nameAddr = baseAddr + DIRENT_SIZE;
    const dataAddr = nameAddr + rootName.length;
    const rootDirent = dirent(DIRENT_DIR, nameAddr, dataAddr, tree.children.length);
    // 先遍历一遍树：资源宏是在递归里按顺序收集的，header 必须在它之后拼
    const treeData = folderBin(tree, dataAddr, defs);

    const header = [
        '#if defined _HONEYGUI_SIMULATOR_',
        'extern unsigned char *resource_root;',
        '',
        defs.ifDefs.join('\n'),
        '',
        '#else',
        defs.elseDefs.join('\n'),
        '',
        '#endif',
        '',
    ].join('\n');

    return {
        bin: concat([rootDirent, rootName, treeData]),
        header,
    };
}
