/**
 * generateRomfsBin 必须与历史 Python 脚本（tools/mkromfs_for_honeygui.py，已移除）的
 * `-b` 输出逐字节一致：产物直接烧到 flash 供运行时按 dirent 遍历，
 * 差一个字节就是资源全部偏移错位。期望值由原脚本对同一目录生成。
 */
import { generateRomfsBin } from '../../simulation/RomfsBin';

function filesOf(entries: Record<string, number[]>): Map<string, Uint8Array> {
    return new Map(Object.entries(entries).map(([name, bytes]) => [name, Uint8Array.from(bytes)]));
}

const hex = (data: Uint8Array): string => Buffer.from(data).toString('hex');

describe('generateRomfsBin', () => {
    // 目录：a.bin（3 字节）、sub/b.txt（2 字节），基地址 0x1000
    const files = filesOf({ 'a.bin': [0, 1, 255], 'sub/b.txt': [0x78, 0x79] });

    it('produces the same bytes as the original mkromfs -b', () => {
        expect(hex(generateRomfsBin(files, 0x1000).bin)).toBe(
            '01000000101000001410000002000000' + // 根 dirent：DIR、名字 0x1010、数据 0x1014、2 项
            '2f000000' +                         // 根名字 "/"，补到 4 字节
            '00000000341000007810000003000000' + // a.bin dirent：FILE、名字 0x1034、数据 0x1078、3 字节
            '010000007b1000007f10000001000000' + // sub dirent：DIR、名字 0x107b、数据 0x107f、1 项
            '612e62696e000000' +                 // "a.bin\0" 补到 8 字节
            '0'.repeat(120) +                    // a.bin 数据前的 60 字节对齐填充
            '0001ff' +                           // a.bin 内容
            '73756200' +                         // "sub\0"，正好 4 字节
            '000000008f100000b810000002000000' + // sub 内的 b.txt dirent：FILE、名字 0x108f、数据 0x10b8
            '622e747874000000' +                 // "b.txt\0" 补到 8 字节
            '0'.repeat(66) +                     // b.txt 数据前的 33 字节对齐填充
            '7879'                               // b.txt 内容
        );
    });

    it('writes ui_resource.h with simulator offsets and absolute addresses', () => {
        expect(generateRomfsBin(files, 0x1000).header).toBe(
`#if defined _HONEYGUI_SIMULATOR_
extern unsigned char *resource_root;

#define   A_BIN                                    (void *)(resource_root + 0x00000078)
#define   B_TXT                                    (void *)(resource_root + 0x000000b8)

#else
#define   A_BIN                                    (void *)(0x00001078)
#define   B_TXT                                    (void *)(0x000010b8)

#endif
`);
    });

    it('keeps offsets relative to the base address while absolute addresses move with it', () => {
        const low = generateRomfsBin(files, 0x1000);
        const high = generateRomfsBin(files, 0x704D1400);

        expect(low.bin.length).toBe(high.bin.length);
        // 相对偏移两种基址下相同
        expect(high.header).toContain('(void *)(resource_root + 0x00000078)');
        // 绝对地址跟着基址走
        expect(high.header).toContain('(void *)(0x704d1478)');
        // dirent 里的地址字段也整体平移
        expect(hex(high.bin.slice(0, 16))).toBe('0100000010144d7014144d7002000000');
    });
});
