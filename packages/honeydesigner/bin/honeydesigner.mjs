#!/usr/bin/env node
// 薄包装：
// - `honeydesigner generate <工程目录>` 走无头生成器（generate.mjs 第一行必须是版本戳，
//   VS Code 扩展靠它判断工程里的生成器是否过期，所以不能带 shebang；npm bin 需要 shebang，包这一层）。
// - `honeydesigner mcp` 启动 MCP 转发层，给外部 AI 工具读取设计器选区并调用校验/生成/构建。
// - `honeydesigner web` 启动本地 Web 版设计器静态服务。
const args = process.argv.slice(2);
if (args[0] === 'mcp') {
    await import('../scripts/honeydesigner-mcp.js');
} else if (args[0] === 'web') {
    process.argv.splice(2, 1);
    await import('../scripts/honeydesigner-web.mjs');
} else {
    if (args[0] === 'generate') {
        process.argv.splice(2, 1);
    }
    await import('../generate.mjs');
}
