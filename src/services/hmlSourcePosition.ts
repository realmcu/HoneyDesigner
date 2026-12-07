/**
 * 在 HML 原文里定位组件的开标签。
 *
 * 校验器不返回行号：解析器把 XML 压平成组件对象，位置信息在这一步就丢了。
 * 而「问题」面板要靠行号才能把波浪线画在出错的标签下面，所以用组件 id 反查一次。
 *
 * 纯函数，不依赖 vscode，可以单独测试。
 */

export interface SourceLineRange {
    /** 0 起始行号 */
    line: number;
    /** 起始列（行首第一个非空白字符） */
    startColumn: number;
    /** 结束列（行尾） */
    endColumn: number;
}

/**
 * 找到 `id="<componentId>"` 所在的行。
 *
 * 找不到时返回 undefined——调用方据此退回到整文件提示，而不是把波浪线画错位置。
 */
export function locateComponentLine(text: string, componentId: string): SourceLineRange | undefined {
    if (!componentId) {
        return undefined;
    }

    const index = text.indexOf(`id="${componentId}"`);
    if (index < 0) {
        return undefined;
    }

    const lineStart = text.lastIndexOf('\n', index) + 1;
    let lineEnd = text.indexOf('\n', index);
    if (lineEnd < 0) {
        lineEnd = text.length;
    }
    const lineText = text.slice(lineStart, lineEnd);

    // 行号 = 这行之前有多少个换行
    let line = 0;
    for (let i = 0; i < lineStart; i++) {
        if (text.charCodeAt(i) === 10) {
            line++;
        }
    }

    const firstNonSpace = lineText.search(/\S/);
    return {
        line,
        startColumn: firstNonSpace < 0 ? 0 : firstNonSpace,
        endColumn: lineText.length,
    };
}
