/**
 * 目录 → romfs 产物的统一入口。
 *
 * 仿真构建、LVGL 外部 bin 打包、工具面板的「生成 ROMFS」都做同一件事：
 * 读一个资源目录，写出 C 源文件、二进制镜像和 ui_resource.h。
 * 这里收拢目录遍历与基地址解析，产物内容由 RomfsC / RomfsBin 生成。
 *
 * 产物与历史 Python 脚本（tools/mkromfs_for_honeygui.py，已移除）逐字节一致，已用真实工程产物对照。
 */
import * as fs from 'fs';
import * as path from 'path';
import { generateRomfsC, romfsRootName } from './RomfsC';
import { generateRomfsBin } from './RomfsBin';

export interface RomfsPackOptions {
    /** 输入目录（已转换的资源） */
    inputDir: string;
    /** `.c` 输出路径；不传则不生成 C */
    cOutputPath?: string;
    /** `.bin` 输出路径；不传则不生成二进制与 ui_resource.h */
    binOutputPath?: string;
    /** 基地址，十六进制字符串（如 '0x704D1400'）；生成二进制时必填 */
    baseAddr?: string;
}

/** 读取目录下全部文件（键为 '/' 分隔的相对路径） */
export function readRomfsDir(inputDir: string): Map<string, Uint8Array> {
    const files = new Map<string, Uint8Array>();
    const walk = (dir: string, rel: string): void => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const relPath = rel ? `${rel}/${entry.name}` : entry.name;
            if (entry.isDirectory()) {
                walk(path.join(dir, entry.name), relPath);
            } else {
                files.set(relPath, new Uint8Array(fs.readFileSync(path.join(dir, entry.name))));
            }
        }
    };
    walk(inputDir, '');
    return files;
}

/** 基地址按十六进制解析（与 Python 脚本的 int(addr, 16) 一致） */
export function parseRomfsBaseAddr(baseAddr: string | undefined): number {
    const addr = parseInt(baseAddr || '', 16);
    if (Number.isNaN(addr)) {
        throw new Error(`Invalid romfs base address: ${baseAddr ?? '(empty)'}`);
    }
    return addr;
}

/**
 * 生成 romfs 产物。ui_resource.h 写在 bin 的同一目录，与 Python 脚本行为一致。
 */
export function writeRomfsArtifacts(options: RomfsPackOptions): void {
    const files = readRomfsDir(options.inputDir);

    if (options.cOutputPath) {
        const name = path.basename(options.cOutputPath);
        fs.writeFileSync(options.cOutputPath, generateRomfsC(files, romfsRootName(name)));
    }

    if (options.binOutputPath) {
        const image = generateRomfsBin(files, parseRomfsBaseAddr(options.baseAddr));
        fs.writeFileSync(options.binOutputPath, image.bin);
        fs.writeFileSync(path.join(path.dirname(options.binOutputPath), 'ui_resource.h'), image.header);
    }
}
