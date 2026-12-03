#!/usr/bin/env node
/**
 * 命令行生成工程代码与 romfs（详见 generate-project.ts）：
 *
 *   node scripts/generate-project.js [工程目录] [--no-code] [--no-romfs] [--quiet]
 *
 * 代码生成与资源转换直接复用 src/ 下的 TypeScript，这里用 esbuild 打包成一个 ES 模块再执行：
 * 生成链路里的 vscode 只用到 l10n.t，换成一个原样返回文本的替身即可。
 */
const path = require('path');
const { pathToFileURL } = require('url');
const esbuild = require('esbuild');

const root = path.join(__dirname, '..');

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

/**
 * 打包进来的 CommonJS 依赖仍会 require Node 内置模块，也会读 __dirname / __filename；
 * ES 模块里两者不存在，按产物自身位置补上。
 */


async function main() {
    const outfile = path.join(root, 'out', 'generate-project.mjs');
    await esbuild.build({
        entryPoints: [path.join(__dirname, 'generate-project.ts')],
        outfile,
        bundle: true,
        platform: 'node',
        format: 'esm',
        target: 'node20',
        plugins: [vscodeStub],
        // 打包进来的 CommonJS 依赖仍会 require Node 内置模块
        banner: {
            js: [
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

    // BuildCore 里残留的 [DEBUG] 图片格式日志：命令行下没有输出面板，直接滤掉
    const log = console.log.bind(console);
    console.log = (...args) => {
        if (typeof args[0] === 'string' && args[0].startsWith('[DEBUG]')) {
            return;
        }
        log(...args);
    };

    await import(pathToFileURL(outfile).href);
}

main().catch(error => {
    console.error(`generate-project: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
});
