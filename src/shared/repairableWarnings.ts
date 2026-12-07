/**
 * 哪些校验警告值得回喂给模型让它重试。
 *
 * 校验器的警告分两类：
 * - **模型确实写错了**（属性名拼错、`w`/`h` 简写、文本组件漏了字体）——回喂之后
 *   它能直接改对，而且改法唯一。
 * - **布局判断**（可点区域过小、出屏、被遮挡）——需要人判断是不是有意的。
 *   让模型去「修」一个刻意叠放的设计，它会把画面改坏，而它自己分辨不出来。
 *
 * 只有前一类进入自动重试，后一类只在界面上提示。
 *
 * 纯函数，不依赖 vscode 也不依赖 ?raw 导入，可以单独测试。
 */

const REPAIRABLE_WARNINGS: readonly RegExp[] = [
    /unknown attribute/,
    /text component has no fontFile/,
];

export function isRepairableWarning(message: string): boolean {
    return REPAIRABLE_WARNINGS.some(pattern => pattern.test(message));
}
