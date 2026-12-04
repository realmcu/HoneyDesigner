#!/usr/bin/env node
/**
 * 从 HML 规范生成属性名清单，输出到 src/shared/hmlAttributeNames.ts。
 *
 *   node scripts/build-hml-attributes.js
 *
 * 属性名的唯一真相源是 hml-spec.md 里的表格：每一行第一格用反引号包起来的
 * 标识符就是一个属性名（通用属性、各组件属性、事件类型、定时器字段都在表里）。
 * 运行时不可能去读 Markdown（浏览器版没有文件系统），所以像 engineSupport 一样
 * 落成常量，并用 src/test/jest/hmlAttributeNames.test.ts 保证与规范同步。
 */
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const specPath = path.join(root, 'vibe-designer', 'skills', 'honeygui-designer', 'references', 'hml-spec.md');
const outPath = path.join(root, 'src', 'shared', 'hmlAttributeNames.ts');

/**
 * 规范表格里没有单列成行、但设计器与代码生成确实认的属性。
 * 新增这类属性时同时更新这里；只改代码不会反映到清单里。
 */
const EXTRAS = [
    'timers',
    'events',
    'sharedTag',
    'characterSets',
    'clickCallback',
    'visible',
    'enabled',
];

/** 表格首格 = 一个反引号标识符 */
const TABLE_NAME = /^\|\s*`([A-Za-z_][A-Za-z0-9_]*)`\s*\|/;
/** 只有这两种表头是「属性/事件 → 取值」的表，其余表格（枚举取值、组件矩阵）不收 */
const ATTRIBUTE_TABLE_HEADER = /^\|\s*(Attribute|Event)\s*\|/;
/** 表格分隔行 |---|---| */
const TABLE_SEPARATOR = /^\|[\s:|-]+\|$/;

function collectAttributeNames(markdown) {
    const names = new Set(EXTRAS);
    let inAttributeTable = false;

    for (const line of markdown.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('|')) {
            inAttributeTable = false;
            continue;
        }
        if (ATTRIBUTE_TABLE_HEADER.test(trimmed)) {
            inAttributeTable = true;
            continue;
        }
        if (TABLE_SEPARATOR.test(trimmed)) {
            continue;
        }
        const match = TABLE_NAME.exec(trimmed);
        if (match && inAttributeTable) {
            names.add(match[1]);
        }
    }
    return [...names].sort();
}

function render(names) {
    const body = names.map(name => `    '${name}',`).join('\n');
    return `/**
 * HML 可识别的属性名清单（由 scripts/build-hml-attributes.js 生成，勿手改）。
 *
 * 数据源：vibe-designer/skills/honeygui-designer/references/hml-spec.md 的表格。
 * 用途：HML 校验器据此发现拼错的属性名（解析器会把未知属性原样留在 data 里，
 * 运行时静默忽略，所以拼错不会有任何报错，只会让设置不生效）。
 *
 * 重新生成：node scripts/build-hml-attributes.js
 * 与规范同步：src/test/jest/hmlAttributeNames.test.ts
 */
export const HML_ATTRIBUTE_NAMES: readonly string[] = [
${body}
];

/** 属性名 → 是否是规范里出现过的属性 */
export const HML_ATTRIBUTE_NAME_SET: ReadonlySet<string> = new Set(HML_ATTRIBUTE_NAMES);
`;
}

function main() {
    const markdown = fs.readFileSync(specPath, 'utf-8');
    const names = collectAttributeNames(markdown);
    fs.writeFileSync(outPath, render(names));
    console.log(`build-hml-attributes: ${names.length} 个属性名 -> ${path.relative(root, outPath)}`);
}

if (require.main === module) {
    main();
}

module.exports = { collectAttributeNames, EXTRAS, TABLE_NAME };
