import * as fs from 'fs';
import * as vscode from 'vscode';
import { HmlValidationService, ValidationResult } from './HmlValidationService';
import { ProjectUtils } from '../utils/ProjectUtils';
import { loadProjectI18nCatalog } from '../project-i18n/files';
import { locateComponentLine } from './hmlSourcePosition';
import { logger } from '../utils/Logger';

/**
 * 把 HML 校验结果发布到 VS Code 的「问题」面板。
 *
 * 校验器原本只能被主动调用：`POST /api/validate-hml`、网页版 AI 面板、`generate.mjs`。
 * 结果就是「AI 改完不一定会自检，用户拖出非法布局更是没人管」——两条路径都依赖
 * 调用方自觉。这里把校验挂到必经之路上：文件保存、磁盘变更、打开时自动跑一次，
 * 结果变成编辑器里的波浪线。
 *
 * 三档可关：
 * - `off`    完全不显示（也不跑，省 CPU）
 * - `errors` 只显示错误（引擎不支持组件、引用的图/字体不存在）
 * - `all`    错误 + 警告（布局、属性拼写），默认
 *
 * 只校验变动的那个文件：一次解析几百个组件是毫秒级，但没必要为一次编辑扫全工程。
 */

export type ValidationLevel = 'off' | 'errors' | 'all';

/** 输入后等这么久再校验，避免连续编辑时反复解析 */
const DEBOUNCE_MS = 400;

/** 不参与校验的目录（构建产物、依赖、版本库） */
const SKIP_SEGMENTS = ['node_modules', 'build', '.git', '.honeygui', 'out', 'dist'];

/** 单条校验结果（结构化的，直接进 API 响应） */
export interface ValidationFinding {
    severity: 'error' | 'warning';
    /** 校验规则产生的分类：structure / attribute / reference / engine / best-practice … */
    type: string;
    message: string;
    componentId?: string;
    /** 1 起始行号；定位不到时为空 */
    line?: number;
}

/** 一个文件的校验结果 */
export interface FileValidationReport {
    /** 相对工程根的 POSIX 路径 */
    file: string;
    /** 毫秒时间戳 */
    updatedAt: number;
    errors: number;
    warnings: number;
    findings: ValidationFinding[];
}

/** 全工程快照，`GET /api/diagnostics` 的响应体 */
export interface ValidationSnapshot {
    files: FileValidationReport[];
    totals: { errors: number; warnings: number };
    generatedAt: number;
}

export class HmlDiagnosticsService implements vscode.Disposable {
    private static _shared: HmlDiagnosticsService | undefined;

    private readonly collection: vscode.DiagnosticCollection;
    private readonly validator = new HmlValidationService();
    private readonly pending = new Map<string, NodeJS.Timeout>();
    private readonly disposables: vscode.Disposable[] = [];
    /** 已经发布过诊断的文件，配置变化时用来重跑 */
    private readonly known = new Set<string>();
    /** 最近一次校验结果，按文件的绝对路径存 */
    private readonly reports = new Map<string, FileValidationReport>();

    constructor() {
        this.collection = vscode.languages.createDiagnosticCollection('honeygui-hml');
        HmlDiagnosticsService._shared = this;
    }

    /**
     * 全局实例。设计器改完组件要立刻重跑校验（那时还没写盘），
     * 从 MessageHandler 拿不到构造时创建的那个，只能走单例。
     */
    static shared(): HmlDiagnosticsService {
        if (!HmlDiagnosticsService._shared) {
            new HmlDiagnosticsService();
        }
        return HmlDiagnosticsService._shared!;
    }

    /** 订阅打开、保存、磁盘变更和配置变化 */
    start(): void {
        const watcher = vscode.workspace.createFileSystemWatcher('**/*.hml');
        this.disposables.push(
            watcher,
            watcher.onDidChange(uri => this.schedule(uri)),
            watcher.onDidCreate(uri => this.schedule(uri)),
            watcher.onDidDelete(uri => this.forget(uri)),
            // 只监听保存是不够的：打开一个本来就出错的文件不会触发任何事件，
            // 用户（和 AI）就看不到问题。这个订阅是「打开即可见」的关键。
            vscode.workspace.onDidOpenTextDocument(document => {
                if (this.accepts(document.uri)) {
                    this.schedule(document.uri);
                }
            }),
            vscode.workspace.onDidSaveTextDocument(document => {
                if (this.accepts(document.uri)) {
                    this.schedule(document.uri);
                }
            }),
            vscode.workspace.onDidCloseTextDocument(document => {
                // 只清编辑器里的波浪线，保留结果：GET /api/diagnostics 还要用
                this.collection.delete(document.uri);
            }),
            vscode.workspace.onDidChangeConfiguration(event => {
                if (event.affectsConfiguration(HmlDiagnosticsService.CONFIG_KEY)) {
                    this.revalidateKnown();
                }
            })
        );

        // 启动时已打开的文件先校验一遍。
        // 再补一次延迟扫描：扩展激活和编辑器恢复存在竞争，激活时 textDocuments
        // 可能是空的，之后再打开也不会触发 onDidOpenTextDocument。
        this.scanOpenDocuments();
        const rescan = setTimeout(() => this.scanOpenDocuments(), 2000);
        this.disposables.push({ dispose: () => clearTimeout(rescan) });
    }

    private scanOpenDocuments(): void {
        for (const document of vscode.workspace.textDocuments) {
            if (this.accepts(document.uri)) {
                this.schedule(document.uri);
            }
        }
    }

    static readonly CONFIG_KEY = 'honeygui.validation.level';

    static level(): ValidationLevel {
        const configured = vscode.workspace.getConfiguration().get<string>(HmlDiagnosticsService.CONFIG_KEY);
        return configured === 'off' || configured === 'errors' || configured === 'all' ? configured : 'all';
    }

    dispose(): void {
        for (const timer of this.pending.values()) {
            clearTimeout(timer);
        }
        this.pending.clear();
        this.disposables.forEach(disposable => disposable.dispose());
        this.collection.dispose();
    }

    private accepts(uri: vscode.Uri): boolean {
        if (!uri.fsPath.toLowerCase().endsWith('.hml')) {
            return false;
        }
        const segments = uri.fsPath.replace(/\\/g, '/').split('/');
        return !SKIP_SEGMENTS.some(segment => segments.includes(segment));
    }

    private schedule(uri: vscode.Uri): void {
        if (!this.accepts(uri)) {
            return;
        }
        const key = uri.fsPath;
        const existing = this.pending.get(key);
        if (existing) {
            clearTimeout(existing);
        }
        this.pending.set(key, setTimeout(() => {
            this.pending.delete(key);
            this.validate(uri);
        }, DEBOUNCE_MS));
    }

    /**
     * 校验一份还没落盘的内容（设计器里的修改）。
     *
     * 传回调而不是内容：拖动会连续触发几十次组件更新，序列化放到防抖之后做一次即可。
     */
    scheduleContent(uri: vscode.Uri, provideText: () => string | undefined): void {
        if (!this.accepts(uri)) {
            return;
        }
        const key = uri.fsPath;
        const existing = this.pending.get(key);
        if (existing) {
            clearTimeout(existing);
        }
        this.pending.set(key, setTimeout(() => {
            this.pending.delete(key);
            const text = provideText();
            if (text === undefined) {
                return;
            }
            this.validate(uri, text);
        }, DEBOUNCE_MS));
    }

    private forget(uri: vscode.Uri): void {
        this.known.delete(uri.fsPath);
        this.reports.delete(uri.fsPath);
        this.collection.delete(uri);
    }

    private revalidateKnown(): void {
        for (const filePath of [...this.known]) {
            this.validate(vscode.Uri.file(filePath));
        }
    }

    /**
     * 校验一份内容。
     *
     * 无论显示级别是什么都会算：结果要留给 `GET /api/diagnostics` 给外部 AI 取，
     * 级别只管「要不要在编辑器里画波浪线」。`off` 是显示偏好，不是关掉校验。
     */
    private validate(uri: vscode.Uri, contentOverride?: string): void {
        // 设计器传进来的内容优先：它比磁盘和 TextDocument 都新
        const text = contentOverride ?? this.readText(uri);
        if (text === undefined) {
            return;
        }

        const projectRoot = ProjectUtils.findProjectRoot(uri.fsPath);
        const i18nCatalog = projectRoot ? loadProjectI18nCatalog(projectRoot) : undefined;

        let result: ValidationResult;
        try {
            result = this.validator.validateHml(text, {
                projectRoot,
                filePath: uri.fsPath,
                i18nCatalog,
                previewLocale: i18nCatalog ? (i18nCatalog.activeLocale || i18nCatalog.defaultLocale) : undefined,
            });
        } catch (error) {
            logger.warn(`[HmlDiagnostics] 校验失败 ${uri.fsPath}: ${error instanceof Error ? error.message : String(error)}`);
            return;
        }

        const findings = this.collectFindings(text, result);
        this.known.add(uri.fsPath);
        this.reports.set(uri.fsPath, {
            file: HmlDiagnosticsService.relativePath(uri.fsPath, projectRoot),
            updatedAt: Date.now(),
            errors: findings.filter(finding => finding.severity === 'error').length,
            warnings: findings.filter(finding => finding.severity === 'warning').length,
            findings,
        });

        const level = HmlDiagnosticsService.level();
        if (level === 'off') {
            this.collection.delete(uri);
            return;
        }
        const shown = level === 'all' ? findings : findings.filter(finding => finding.severity === 'error');
        this.collection.set(uri, shown.map(finding => this.toDiagnostic(text, finding)));
    }

    /**
     * 最近一次自动校验的全部结果，供 `GET /api/diagnostics` 使用。
     *
     * 外部 AI 改完文件后不必逐个文件调 validate-hml：扩展已经算过一遍，
     * 这里一次把全工程的结果取走。
     */
    snapshot(filePath?: string): ValidationSnapshot {
        const files = [...this.reports.values()]
            .filter(report => !filePath || report.file === filePath)
            .sort((a, b) => a.file.localeCompare(b.file))
            .map(report => ({ ...report, findings: [...report.findings] }));

        return {
            files,
            totals: {
                errors: files.reduce((sum, report) => sum + report.errors, 0),
                warnings: files.reduce((sum, report) => sum + report.warnings, 0),
            },
            generatedAt: Date.now(),
        };
    }

    private static relativePath(filePath: string, projectRoot?: string): string {
        if (!projectRoot) {
            return filePath.replace(/\\/g, '/');
        }
        const root = projectRoot.replace(/\\/g, '/').replace(/\/+$/, '');
        const unified = filePath.replace(/\\/g, '/');
        return unified.toLowerCase().startsWith(`${root.toLowerCase()}/`)
            ? unified.slice(root.length + 1)
            : unified;
    }

    /** 优先用编辑器里的内容：外部改动打开后，磁盘可能还没同步 */
    private readText(uri: vscode.Uri): string | undefined {
        const open = vscode.workspace.textDocuments.find(document => document.uri.fsPath === uri.fsPath);
        if (open) {
            return open.getText();
        }
        try {
            return fs.readFileSync(uri.fsPath, 'utf-8');
        } catch {
            return undefined;
        }
    }

    /** 把校验结果摊平成统一的条目：显示级别只影响「发不发布」，不影响这里 */
    private collectFindings(text: string, result: ValidationResult): ValidationFinding[] {
        const findings: ValidationFinding[] = [];

        for (const error of result.errors) {
            findings.push({
                severity: 'error',
                type: error.type,
                message: error.componentId ? `[${error.componentId}] ${error.message}` : error.message,
                componentId: error.componentId,
                line: this.lineOf(text, error.componentId),
            });
        }

        for (const warning of result.warnings) {
            findings.push({
                severity: 'warning',
                type: warning.type,
                message: warning.componentId ? `[${warning.componentId}] ${warning.message}` : warning.message,
                componentId: warning.componentId,
                line: this.lineOf(text, warning.componentId),
            });
        }

        return findings;
    }

    private toDiagnostic(text: string, finding: ValidationFinding): vscode.Diagnostic {
        const diagnostic = new vscode.Diagnostic(
            HmlDiagnosticsService.rangeOf(text, finding.componentId),
            finding.message,
            finding.severity === 'error' ? vscode.DiagnosticSeverity.Error : vscode.DiagnosticSeverity.Warning
        );
        diagnostic.source = 'HoneyDesigner';
        diagnostic.code = finding.type;
        return diagnostic;
    }

    /** 行号（1 起始，方便和编译器输出对齐）；定位不到时为空 */
    private lineOf(text: string, componentId?: string): number | undefined {
        const located = componentId ? locateComponentLine(text, componentId) : undefined;
        return located ? located.line + 1 : undefined;
    }

    /**
     * 把诊断定位到组件的开标签上。
     *
     * 校验器不带行号（解析器不保留位置信息），用组件 id 在原文里反查一次就够了——
     * 「问题」面板里点一下能跳到具体的标签，比整文件一条 0:0 的提示有用得多。
     */
    private static rangeOf(text: string, componentId?: string): vscode.Range {
        const located = componentId ? locateComponentLine(text, componentId) : undefined;
        if (!located) {
            return new vscode.Range(0, 0, 0, 0);
        }
        return new vscode.Range(located.line, located.startColumn, located.line, located.endColumn);
    }
}
