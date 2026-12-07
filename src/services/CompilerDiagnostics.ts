/**
 * 编译输出 → 结构化诊断。
 *
 * 编译失败时，仿真输出通道里是一堆 gcc / MinGW / CMake / SCons 原文。人和 AI 都只能
 * 从里面捞「哪个文件第几行错了」，而 AI 拿不到输出通道，只能看到 exit code。
 *
 * 这里只做格式识别，不判断对错：把已知的几种编译器/链接器/构建器输出形态收敛成
 * {severity, file, line, column, message}，认不出的行原样保留为 error。
 *
 * 纯函数，不依赖 vscode，可单独测试。
 */

export type DiagnosticSeverity = 'error' | 'warning' | 'note';

export interface CompilerDiagnostic {
    severity: DiagnosticSeverity;
    /** 相对工程根的 POSIX 路径；无法归一到工程内时保留编译器给出的原始形态 */
    file?: string;
    /** 1 起始 */
    line?: number;
    /** 1 起始；编译器没给时为空 */
    column?: number;
    message: string;
}

/** `path:12:34: error: message`（列号可省，Windows 盘符里的 `:` 靠「必须跟数字」区分） */
const LOCATED = /^(?<file>.+?):(?<line>\d+)(?::(?<column>\d+))?:\s*(?<severity>fatal error|error|warning|note):\s*(?<message>.+)$/i;

/** 链接错误：`xxx.obj):file.c:(.text+0x12): undefined reference to 'sym'` */
const LINKER_UNDEFINED = /undefined reference to\s+['`]?(?<symbol>[^'`]+)['`]?\s*$/i;
/** 重复定义：`multiple definition of 'sym'` */
const LINKER_MULTIPLE = /multiple definition of\s+['`]?(?<symbol>[^'`]+)['`]?\s*$/i;
/** SCons / make 的汇总行：`scons: *** [build/app.exe] Error 1` */
const BUILD_TOOL_FAILURE = /^(?:scons|make(?:\[\d+\])?):\s*\*\*\*/;
/** 带 `error:`/`Error:` 但没有文件位置的兜底行 */
const UNLOCATED_ERROR = /\b(?:fatal\s+)?error\b\s*:/i;

/** 编译器打印的上下文行，没有诊断价值 */
const CONTEXT_LINE = /^(?:In file included from|In function|In member function|from |\s*[|^~]+\s*$|\s*\d+\s*\|)/;

/**
 * 解析一批编译输出行。
 *
 * @param lines      编译器/构建器的原始输出（stdout 与 stderr 按时间顺序拼接）
 * @param projectRoot 工程根目录；给出时把工程内的绝对路径改写成相对路径
 */
export function parseCompilerDiagnostics(lines: string[], projectRoot?: string): CompilerDiagnostic[] {
    const diagnostics: CompilerDiagnostic[] = [];
    const seen = new Set<string>();

    const push = (diagnostic: CompilerDiagnostic): void => {
        const key = `${diagnostic.severity}|${diagnostic.file || ''}|${diagnostic.line ?? ''}|${diagnostic.column ?? ''}|${diagnostic.message}`;
        if (seen.has(key)) {
            return;
        }
        seen.add(key);
        diagnostics.push(diagnostic);
    };

    for (const raw of lines) {
        const line = raw.trim();
        if (!line || CONTEXT_LINE.test(line)) {
            continue;
        }

        const located = LOCATED.exec(line);
        if (located?.groups) {
            const severity = located.groups.severity.toLowerCase().startsWith('warn')
                ? 'warning'
                : located.groups.severity.toLowerCase() === 'note'
                    ? 'note'
                    : 'error';
            push({
                severity,
                file: normalizeFile(located.groups.file, projectRoot),
                line: Number(located.groups.line),
                column: located.groups.column ? Number(located.groups.column) : undefined,
                message: located.groups.message.trim(),
            });
            continue;
        }

        const undefinedReference = LINKER_UNDEFINED.exec(line);
        if (undefinedReference?.groups) {
            push({
                severity: 'error',
                message: `undefined reference to '${undefinedReference.groups.symbol.trim()}'`,
            });
            continue;
        }

        const multipleDefinition = LINKER_MULTIPLE.exec(line);
        if (multipleDefinition?.groups) {
            push({
                severity: 'error',
                message: `multiple definition of '${multipleDefinition.groups.symbol.trim()}'`,
            });
            continue;
        }

        if (BUILD_TOOL_FAILURE.test(line)) {
            push({ severity: 'error', message: line });
            continue;
        }

        if (UNLOCATED_ERROR.test(line)) {
            push({ severity: 'error', message: line });
        }
    }

    return diagnostics;
}

/** 把工程内的绝对路径改成相对工程根的 POSIX 路径；其余只统一分隔符 */
function normalizeFile(file: string, projectRoot?: string): string {
    const unified = file.replace(/\\/g, '/');
    if (!projectRoot) {
        return unified;
    }
    const root = projectRoot.replace(/\\/g, '/').replace(/\/+$/, '');
    const lowerRoot = root.toLowerCase();
    const lowerFile = unified.toLowerCase();
    if (lowerFile === lowerRoot) {
        return '';
    }
    if (lowerFile.startsWith(`${lowerRoot}/`)) {
        return unified.slice(root.length + 1);
    }
    return unified;
}

/** 统计各类诊断条数，用于给调用方一个不用遍历的摘要 */
export function summarizeDiagnostics(diagnostics: CompilerDiagnostic[]): { errors: number; warnings: number } {
    let errors = 0;
    let warnings = 0;
    for (const diagnostic of diagnostics) {
        if (diagnostic.severity === 'error') {
            errors++;
        } else if (diagnostic.severity === 'warning') {
            warnings++;
        }
    }
    return { errors, warnings };
}
