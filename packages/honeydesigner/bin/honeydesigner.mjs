#!/usr/bin/env node
// 薄包装：generate.mjs 第一行必须是版本戳（VS Code 扩展靠它判断工程里的生成器是否过期），
// 不能带 shebang；npm bin 需要 shebang，所以包这一层，并兼容 `honeydesigner generate <工程目录>`。
const args = process.argv.slice(2);
if (args[0] === 'generate') {
    process.argv.splice(2, 1);
}
await import('../generate.mjs');
