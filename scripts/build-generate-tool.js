#!/usr/bin/env node
/**
 * 打包单文件命令行生成工具，输出到 dist/generate-tool/：
 *
 *   node scripts/build-generate-tool.js
 *
 * 产物 generate.mjs 自带全部 JS 依赖，只需要 Node（18+），
 * 不需要 npm install、不需要 VS Code、不需要 Python：
 *
 *   node generate.mjs <工程目录> [--no-code] [--no-romfs]
 *
 * 与扩展内的「生成代码」和资源转换走同一份源码（scripts/generate-project.ts）。
 */
const fs = require('fs');
const path = require('path');
const esbuild = require('esbuild');

const root = path.join(__dirname, '..');
const outDir = path.join(root, 'dist', 'generate-tool');

const vscodeStub = {
    name: 'vscode-stub',
    setup(build) {
        build.onResolve({ filter: /^vscode$/ }, () => ({ path: 'vscode', namespace: 'vscode-stub' }));
        build.onLoad({ filter: /.*/, namespace: 'vscode-stub' }, () => ({
            contents: `export const l10n = {
                t(message, ...args) {
                    const text = typeof message === 'string' ? message : message.message;
                    return text.replace(/\\{(\\d+)\\}/g, (match, i) => i < args.length ? String(args[i]) : match);
                },
            };`,
            loader: 'js',
        }));
    },
};

const README = `HoneyGUI 命令行生成工具
========================

只需要 Node（18 或更高）。不需要 VS Code、不需要 npm install、不需要 Python。

用法：

    node generate.mjs <工程目录> [选项]

    工程目录        含 project.json、ui/、assets/ 的那一层，缺省为当前目录
    --no-code       只转换资源并打包 romfs，不生成 C 代码
    --no-romfs      只生成 C 代码，不转换资源、不打包 romfs
    --quiet         只输出错误
    --json          stdout 只输出一份 JSON 报告（进度信息改到 stderr），给宿主工具用

产物（都在工程目录下）：

    src/                              生成的 C 代码
    build/assets/                     转换后的资源（图片/字体/…）
    build/assets/version.txt          资源包标识，生成代码会校验它
    build/app_romfs.c                 romfs 的 C 源文件
    build/app_romfs_<基址>.bin        romfs 二进制镜像（UART 下载/烧写用）
    build/ui_resource.h               文件名 → 资源地址的宏
    build/groups/<分组>/…             资源分组项目额外生成每个分组的独立 romfs

说明：

* 工程里含视频资源时需要 ffmpeg 在 PATH 中；纯图片/字体工程不需要。
* 生成的代码与 romfs 与 HoneyDesigner 插件「仿真」流程的输出逐字节一致。
`;

async function main() {
    fs.mkdirSync(outDir, { recursive: true });
    const outfile = path.join(outDir, 'generate.mjs');
    const version = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;

    const result = await esbuild.build({
        entryPoints: [path.join(__dirname, 'generate-project.ts')],
        outfile,
        bundle: true,
        platform: 'node',
        format: 'esm',
        target: 'node18',
        plugins: [vscodeStub],
        metafile: true,
        // 打包进来的 CommonJS 依赖会 require Node 内置模块，也会读 __dirname / __filename；
        // ES 模块里两者不存在，按产物自身位置补上，这样文件放哪里都能跑。
        banner: {
            js: [
                // 第一行留给版本戳：扩展打开工程时读它，判断工程里那份是不是旧生成器
                `// @honeygui-generate-version ${version}`,
                "import { createRequire as __createRequire } from 'module';",
                "import { fileURLToPath as __fileURLToPath } from 'url';",
                "import { dirname as __pathDirname } from 'path';",
                'const require = __createRequire(import.meta.url);',
                'const __filename = __fileURLToPath(import.meta.url);',
                'const __dirname = __pathDirname(__filename);',
            ].join('\n'),
        },
        logLevel: 'warning',
    });

    fs.writeFileSync(path.join(outDir, 'README.txt'), README);

    const size = fs.statSync(outfile).size;
    const inputs = Object.keys(result.metafile.inputs).length;
    console.log(`build-generate-tool: ${path.relative(root, outfile)} (${(size / 1024 / 1024).toFixed(1)} MB, ${inputs} 个模块)`);
    console.log('build-generate-tool: 拷到目标机器后执行 node generate.mjs <工程目录>');
}

main().catch(error => {
    console.error(`build-generate-tool: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
});
