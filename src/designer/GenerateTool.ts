/**
 * 命令行生成工具（generate.mjs）的分发。
 *
 * 工具由 `npm run build:generate-tool` 打包成单文件（dist/generate-tool/generate.mjs），
 * 随扩展一起发布：创建工程时拷进工程根目录（与 project.json 平级），老工程在打开时
 * 提示用户补一份。有了它，工程目录本身就能在一台只有 Node 的机器上生成 C 与 romfs，
 * 不需要 VS Code、npm install 或 Python。
 *
 * 版本戳写在文件第一行。工程里那份落后于扩展自带的版本时必须提示更新——旧生成器
 * 配新 HML 语法会静默生成错的代码，这比没有工具更危险。
 */
import * as fs from 'fs';
import * as path from 'path';

export const GENERATE_TOOL_FILE = 'generate.mjs';
const VERSION_PREFIX = '// @honeygui-generate-version ';

/** README 里这一节的边界标记：有标记就原地替换，没有就插入，永远不动其它内容 */
const README_START = '<!-- honeygui-generate:start -->';
const README_END = '<!-- honeygui-generate:end -->';

export type GenerateToolState =
    /** 扩展里没有打包好的工具（开发态未执行 build:generate-tool） */
    | 'unavailable'
    /** 工程里没有 */
    | 'missing'
    /** 工程里那份版本与扩展自带的不一致（含没有版本戳的手工文件） */
    | 'outdated'
    /** 一致 */
    | 'current';

export interface GenerateToolStatus {
    state: GenerateToolState;
    /** 工程里那一份的版本 */
    installed?: string;
    /** 扩展自带那一份的版本 */
    bundled?: string;
}

export class GenerateTool {
    /** 扩展自带的工具路径 */
    static bundledPath(extensionPath: string): string {
        return path.join(extensionPath, 'dist', 'generate-tool', GENERATE_TOOL_FILE);
    }

    /** 读文件第一行的版本戳 */
    static versionOf(file: string): string | undefined {
        try {
            const fd = fs.openSync(file, 'r');
            try {
                const buffer = Buffer.alloc(256);
                const read = fs.readSync(fd, buffer, 0, buffer.length, 0);
                const firstLine = buffer.subarray(0, read).toString('utf-8').split('\n')[0].trim();
                return firstLine.startsWith(VERSION_PREFIX)
                    ? firstLine.slice(VERSION_PREFIX.length).trim()
                    : undefined;
            } finally {
                fs.closeSync(fd);
            }
        } catch {
            return undefined;
        }
    }

    static status(extensionPath: string, projectRoot: string): GenerateToolStatus {
        const bundled = this.versionOf(this.bundledPath(extensionPath));
        if (!bundled) {
            // 没有打包产物时不做任何提示：开发态本来就没有，CI 里也不该弹窗
            return { state: 'unavailable' };
        }
        const tool = path.join(projectRoot, GENERATE_TOOL_FILE);
        if (!fs.existsSync(tool)) {
            return { state: 'missing', bundled };
        }
        const installed = this.versionOf(tool);
        return {
            state: installed === bundled ? 'current' : 'outdated',
            installed,
            bundled,
        };
    }

    /** 拷一份到工程根目录（顺带把 README 那一节补上），返回写入的路径 */
    static install(extensionPath: string, projectRoot: string): string {
        const source = this.bundledPath(extensionPath);
        if (!fs.existsSync(source)) {
            throw new Error(`generate tool bundle not found: ${source}`);
        }
        const target = path.join(projectRoot, GENERATE_TOOL_FILE);
        fs.copyFileSync(source, target);
        this.ensureReadmeSection(projectRoot);
        return target;
    }

    /** README 里自动维护的那一节（标记包起来，便于原文替换） */
    static readmeSection(): string {
        return [
            README_START,
            '## Command-line generation',
            '',
            'The `generate.mjs` next to `project.json` regenerates the C code and the romfs image on any machine with Node 18 or newer -- no VS Code, no `npm install`, no Python needed. Run it from the project folder:',
            '',
            '```bash',
            'node generate.mjs',
            '```',
            '',
            'It writes `src/*.c`, `build/assets/`, `build/app_romfs.c`, `build/app_romfs_<base address>.bin` and `build/ui_resource.h`. Pass `--no-code` or `--no-romfs` to run only one half. Opening the project in HoneyDesigner offers to refresh this file when the extension bundles a newer generator.',
            README_END,
        ].join('\n');
    }

    /**
     * 把 README 里的这一节补齐或刷新。
     *
     * 只动标记之间的内容：老工程里手写的说明原样保留。工程没有 README 时什么都不做
     * ——不替用户凭空造一个。返回是否真的改了文件。
     */
    static ensureReadmeSection(projectRoot: string): boolean {
        if (!fs.existsSync(path.join(projectRoot, GENERATE_TOOL_FILE))) {
            return false;
        }
        const readmePath = path.join(projectRoot, 'README.md');
        if (!fs.existsSync(readmePath)) {
            return false;
        }

        const original = fs.readFileSync(readmePath, 'utf-8');
        const section = this.readmeSection();
        let updated: string;

        const start = original.indexOf(README_START);
        const end = original.indexOf(README_END);
        if (start >= 0 && end > start) {
            updated = original.slice(0, start) + section + original.slice(end + README_END.length);
        } else {
            // 优先插在 HML 格式说明之前；没有这个标题就追加到末尾
            const anchor = original.indexOf('## HML File Format');
            updated = anchor >= 0
                ? original.slice(0, anchor) + section + '\n\n' + original.slice(anchor)
                : original.replace(/\s*$/, '') + '\n\n' + section + '\n';
        }

        if (updated === original) {
            return false;
        }
        fs.writeFileSync(readmePath, updated, 'utf-8');
        return true;
    }
}
