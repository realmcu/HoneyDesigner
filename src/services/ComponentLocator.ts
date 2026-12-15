/**
 * 控件定位：给一个控件 id，回答「该改哪儿」。
 *
 * 外部 AI 读到选区后只知道控件 id，不知道它在哪个文件的哪一行、引用了哪些资源、
 * 绑了什么事件、回调函数写在哪里。这个服务把这些静态信息一次性给全。
 *
 * 两条必须守住的边界：
 * 1. **只在能确认时给文件**。代码里同一个函数名可能出现很多次：weak 桩（生成目录里
 *    `__attribute__((weak))` 带 TODO 的那个）、头文件声明、框架里的调用点、用户的真实实现。
 *    只有唯一一处真正实现时才算「确认」，否则只列出候选并说明不确定。
 * 2. **不把「HML 没绑事件」说成「用户代码没控制它」**。C 代码完全可以按控件 id 直接操作
 *    控件而不经过 HML 事件绑定，静态扫描看不出这种关系，所以只能说「HML 里没有绑定」。
 */
import * as fs from 'fs';
import * as path from 'path';
import { HmlParser } from '../hml/HmlParser';
import type { Component } from '../hml/types';
import type { EventConfig } from '../hml/eventTypes';
import { locateComponentLine } from './hmlSourcePosition';
import { ProjectUtils } from '../utils/ProjectUtils';

/** 回调函数名的每一处出现，按语义分类 */
export type CallbackOccurrenceKind =
    /** 真正的实现（非 weak、非声明） */
    | 'definition'
    /** 生成目录里的 weak 桩：用户没实现时用它顶上，不代表用户代码 */
    | 'weak-stub'
    /** 头文件里的声明 */
    | 'declaration'
    /** 调用点 / 注释等其它引用 */
    | 'reference';

export interface CallbackOccurrence {
    /** 工程相对路径（POSIX） */
    file: string;
    /** 1 起始行号 */
    line: number;
    kind: CallbackOccurrenceKind;
    /** 该行原文（去首尾空白） */
    text: string;
}

export interface CallbackReport {
    name: string;
    occurrences: CallbackOccurrence[];
    /**
     * 是否确认到唯一实现。false 时不要断言「回调在这里」，
     * 只能把 occurrences 当作候选。
     */
    confirmed: boolean;
    /** 确认到的实现位置（confirmed 时才有） */
    definition?: { file: string; line: number };
}

export interface ComponentAsset {
    /** 来自哪个属性：src / imageOn / imageOff / fontFile */
    attribute: string;
    /** HML 里写的原始值 */
    value: string;
    /** HML 里写的形式怎么解析：assets/ 相对工程根，/ 开头相对 assets 目录 */
    absolutePath: string;
    exists: boolean;
    kind: 'image' | 'font';
}

export interface LocatedEvent {
    type: string;
    message?: string;
    children?: string;
    actions: Array<{ type: string; target?: string; message?: string; functionName?: string }>;
    /** 绑定到 C 函数的回调名（callFunction / onMessage.handler） */
    callbacks: string[];
}

export interface ComponentLocation {
    found: true;
    component: {
        id: string;
        name: string;
        type: string;
        parent: string | null;
        position: { x: number; y: number; width: number; height: number };
        styleName?: string;
    };
    hml: {
        /** 工程相对路径（POSIX） */
        file: string;
        absolutePath: string;
        /** 1 起始行号；HML 里找不到 id 时为空 */
        line?: number;
        /** 该行原文 */
        snippet?: string;
        /** 该文件当前有未保存的设计器改动，磁盘内容可能落后于画布 */
        unsavedChanges: boolean;
    };
    assets: ComponentAsset[];
    events: LocatedEvent[];
    callbacks: CallbackReport[];
    /**
     * HML 里没有任何事件绑定，而代码里可能仍在按 id 操作这个控件——静态扫描证明不了，
     * 所以这里只陈述事实，不下结论。
     */
    eventsUnbound: boolean;
    notes: string[];
}

export interface LocateOptions {
    projectRoot: string;
    filePath: string;
    componentId: string;
    /** 搜索回调实现的最大文件数，避免扫超大工程 */
    maxScanFiles?: number;
    /** 该文件在设计器里有未保存改动：磁盘内容可能落后于画布，行号以磁盘为准 */
    unsavedChanges?: boolean;
}

const DEFAULT_MAX_SCAN_FILES = 400;
/** 单个源文件最大读取字节数；超过跳过 */
const MAX_SOURCE_BYTES = 2 * 1024 * 1024;
const SOURCE_EXTENSIONS = new Set(['.c', '.h', '.cpp', '.hpp', '.cc']);

/**
 * 判断某一行里函数名的出现属于哪种语义。
 *
 * 规则简单但够用：weak 属性 → 桩；以 `;` 结尾 → 声明；其余带函数名的行 → 实现或调用。
 * 调用点靠「行内有名字 + 行尾不是 `{`」进一步区分只在 reference 里混着，不影响
 * confirmed 的判定（confirmed 只认唯一实现）。
 */
export function classifyCallbackLine(lineText: string, functionName: string): CallbackOccurrenceKind {
    const text = lineText.trim();
    if (!text) {
        return 'reference';
    }
    if (/^\/\//.test(text) || /^\*/.test(text) || /^\/\*/.test(text)) {
        return 'reference';
    }
    if (text.includes('__attribute__') && text.includes('weak')) {
        return 'weak-stub';
    }

    const escaped = escapeRegExp(functionName);
    if (!new RegExp(`\\b${escaped}\\s*\\(`).test(text)) {
        return 'reference';
    }
    // 行首就是函数名 → 调用，不是定义
    if (new RegExp(`^${escaped}\\s*\\(`).test(text)) {
        return 'reference';
    }
    // 有返回类型在前、以分号结尾 → 声明
    if (text.endsWith(';')) {
        return 'declaration';
    }
    // 有返回类型、不以分号结尾 → 定义（`void on_x(...)` / `static void on_x(...) {`）
    if (text.endsWith('{') || text.endsWith(')')) {
        return 'definition';
    }
    return 'reference';
}

function escapeRegExp(text: string): string {
    return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 递归收集工程源码文件（限制数量，跳过构建产物目录） */
function collectSourceFiles(projectRoot: string, maxFiles: number): string[] {
    const found: string[] = [];
    const skipDirs = new Set(['node_modules', '.git', '.vscode', 'build', 'out', 'dist', '.honeygui']);
    const walk = (dir: string): void => {
        if (found.length >= maxFiles) {
            return;
        }
        let entries: fs.Dirent[];
        try {
            entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
            return;
        }
        for (const entry of entries) {
            if (found.length >= maxFiles) {
                return;
            }
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                if (!skipDirs.has(entry.name)) {
                    walk(full);
                }
            } else if (SOURCE_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
                found.push(full);
            }
        }
    };
    walk(projectRoot);
    return found;
}

/** 在工程源码里找函数名的所有出现 */
export function findCallbackOccurrences(
    projectRoot: string,
    functionName: string,
    maxScanFiles: number = DEFAULT_MAX_SCAN_FILES,
): CallbackOccurrence[] {
    if (!functionName) {
        return [];
    }
    const wordPattern = new RegExp(`\\b${escapeRegExp(functionName)}\\b`);
    const occurrences: CallbackOccurrence[] = [];

    for (const file of collectSourceFiles(projectRoot, maxScanFiles)) {
        let text: string;
        try {
            if (fs.statSync(file).size > MAX_SOURCE_BYTES) {
                continue;
            }
            text = fs.readFileSync(file, 'utf-8');
        } catch {
            continue;
        }
        if (!wordPattern.test(text)) {
            continue;
        }
        const lines = text.split(/\r?\n/);
        lines.forEach((lineText, index) => {
            if (!wordPattern.test(lineText)) {
                return;
            }
            // 纯注释行里提到函数名不算位置：候选列表要能直接指给 AI 看
            if (/^\s*(\/\/|\/\*|\*)/.test(lineText)) {
                return;
            }
            occurrences.push({
                file: toPosix(path.relative(projectRoot, file)),
                line: index + 1,
                kind: classifyCallbackLine(lineText, functionName),
                text: lineText.trim(),
            });
        });
    }
    return occurrences;
}

/**
 * 汇总回调位置。只有「唯一一处非桩实现」才算确认：
 * 桩和声明到处都有，出现两处实现时也可能是一份在 user/、一份是用户自己另写的，
 * 这种情况必须让人判断，不能替 AI 选一个。
 */
export function summarizeCallbacks(occurrences: CallbackOccurrence[], name: string): CallbackReport {
    const definitions = occurrences.filter(o => o.kind === 'definition');
    const confirmed = definitions.length === 1;
    return {
        name,
        occurrences,
        confirmed,
        ...(confirmed ? { definition: { file: definitions[0].file, line: definitions[0].line } } : {}),
    };
}

function toPosix(filePath: string): string {
    return filePath.split(path.sep).join('/');
}

/** 从组件属性里收集资源引用 */
export function collectComponentAssets(projectRoot: string, component: Component): ComponentAsset[] {
    const data = component.data || {};
    const assetsDir = ProjectUtils.getAssetsDir(projectRoot);
    const refs: Array<{ attribute: string; value: unknown; kind: 'image' | 'font' }> = [
        { attribute: 'src', value: data.src, kind: 'image' },
        { attribute: 'imageOn', value: (data as Record<string, unknown>).imageOn, kind: 'image' },
        { attribute: 'imageOff', value: (data as Record<string, unknown>).imageOff, kind: 'image' },
        { attribute: 'fontFile', value: data.fontFile, kind: 'font' },
    ];

    return refs
        .filter((ref): ref is { attribute: string; value: string; kind: 'image' | 'font' } =>
            typeof ref.value === 'string' && ref.value.length > 0)
        .map(ref => {
            // HML 约定：图片写 assets/ 开头（相对工程根），字体写 / 开头（相对 assets 目录）
            const absolutePath = ref.value.startsWith('/')
                ? path.join(assetsDir, ref.value.replace(/^\/+/, ''))
                : path.join(projectRoot, ref.value);
            return {
                attribute: ref.attribute,
                value: ref.value,
                absolutePath,
                exists: fs.existsSync(absolutePath),
                kind: ref.kind,
            };
        });
}

/** HML 里绑定的事件 → 便于阅读的结构 */
export function collectComponentEvents(component: Component): LocatedEvent[] {
    const configs: EventConfig[] = Array.isArray(component.eventConfigs) ? component.eventConfigs : [];
    return configs.map(config => {
        const callbacks: string[] = [];
        const actions = (config.actions || []).map(action => {
            if (action.type === 'callFunction' && action.functionName) {
                callbacks.push(action.functionName);
            }
            return {
                type: action.type,
                ...(action.target ? { target: action.target } : {}),
                ...(action.message ? { message: action.message } : {}),
                ...(action.functionName ? { functionName: action.functionName } : {}),
            };
        });
        return {
            type: config.type,
            ...(config.message ? { message: config.message } : {}),
            actions,
            callbacks,
        };
    });
}

/** 在组件树里按 id 找控件 */
export function findComponentById(components: Component[], componentId: string): Component | undefined {
    return components.find(component => component.id === componentId);
}

/**
 * 定位一个控件。找不到时返回 null，调用方据此明确回答「定位不到」，
 * 不要猜文件或退回别的控件。
 */
export function locateComponent(options: LocateOptions): ComponentLocation | null {
    const { projectRoot, filePath, componentId, maxScanFiles } = options;

    let text: string;
    try {
        text = fs.readFileSync(filePath, 'utf-8');
    } catch {
        return null;
    }

    let components: Component[];
    try {
        const parsed = new HmlParser().parse(text, filePath);
        components = (parsed.view?.components || []) as Component[];
    } catch {
        return null;
    }

    const component = findComponentById(components, componentId);
    if (!component) {
        return null;
    }

    const lineInfo = locateComponentLine(text, componentId);
    const events = collectComponentEvents(component);

    // 从事件里收集回调名；去重，保持顺序
    const callbackNames = [...new Set(events.flatMap(event => event.callbacks))];
    const callbacks = callbackNames.map(name =>
        summarizeCallbacks(findCallbackOccurrences(projectRoot, name, maxScanFiles), name));

    const notes: string[] = [];
    if (events.length === 0) {
        notes.push(
            'No event is bound to this control in the HML. C code may still drive it directly by id — '
            + 'static analysis cannot tell, so do not conclude that user code leaves it untouched.');
    }
    for (const callback of callbacks) {
        if (callback.confirmed) {
            continue;
        }
        const definitions = callback.occurrences.filter(o => o.kind === 'definition');
        notes.push(
            definitions.length === 0
                ? `Callback ${callback.name} has no implementation found in the project sources. The generated weak stub is not user code.`
                : `Callback ${callback.name} has ${definitions.length} implementations; ask the user which one is live instead of picking one.`);
    }

    return {
        found: true,
        component: {
            id: component.id,
            name: component.name || component.id,
            type: component.type,
            parent: component.parent ?? null,
            position: {
                x: component.position.x,
                y: component.position.y,
                width: component.position.width,
                height: component.position.height,
            },
            ...(component.styleName ? { styleName: component.styleName } : {}),
        },
        hml: {
            file: toPosix(path.relative(projectRoot, filePath)),
            absolutePath: filePath,
            ...(lineInfo ? { line: lineInfo.line + 1, snippet: text.split(/\r?\n/)[lineInfo.line]?.trim() } : {}),
            unsavedChanges: options.unsavedChanges === true,
        },
        assets: collectComponentAssets(projectRoot, component),
        events,
        callbacks,
        eventsUnbound: events.length === 0,
        notes,
    };
}
