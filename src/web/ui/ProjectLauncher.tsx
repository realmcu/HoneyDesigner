/**
 * 浏览器版启动页：最近工程、新建工程、导入 ZIP、打开本地目录
 *
 * 布局有两种状态：
 * - 没有最近工程：完整 Hero（标题 + 入口 + 设计/代码预览）→ 示例工程 → 最近工程空状态
 * - 有最近工程：紧凑标题与入口 → 最近工程列表 → 示例工程
 * 两种状态共用同一套入口按钮，顺序固定：新建工程 / 打开本地文件夹 / 导入 ZIP。
 */
import React, { useEffect, useRef, useState } from 'react';
import {
    Folder, FolderInput, ChevronRight, ChevronDown, ArrowUpRight, ArrowRight,
    Plus, Github, X, Image as ImageIcon,
    Download, FileArchive, Circle, Square, RectangleHorizontal, ExternalLink,
} from 'lucide-react';
import {
    StoredProject,
    ProjectSummary,
    listProjects,
    deleteProject,
    clearProjectHistory,
    saveProjectRecord,
    discardProject,
    writeBrowserFiles,
    writeDirectoryFiles,
    replaceBrowserProject,
    createProjectId,
    pickProjectDirectory,
    directoryContainsProject,
    createProjectDirectory,
    projectFolderName,
    readProjectSummary,
    readBrowserFiles,
    remoteProjectOf,
    pruneMissingRemoteProjects,
} from '../host/projectStore';
import { describeFolderError } from './folderErrors';
import { encodeBase64 } from '../host/remoteProject';
import { scaffoldProject, NewProjectOptions, PROJECT_NAME_PATTERN } from '../host/projectScaffold';
import { importProjectZip } from '../host/projectZip';
import { GitHubImportDialog, GitHubImportResult } from './GitHubImportDialog';
import { isDirectoryAccessSupported, getWebLocale, setWebLocale, WebLocale } from '../host/webEnvironment';
import { DEFAULT_ROMFS_BASE_ADDR } from '../../common/ProjectConfig';
import { t, setLocale } from '../../webview/i18n';
import { WEB_EXAMPLES, WebExample, exampleSourceKey } from '../host/exampleProjects';

const RESOLUTIONS = ['410X502', '480X272', '800X480', '1024X600', '1280X720'];
const MIN_SDKS = ['API 2: HoneyGUI V1.1.0', 'API 3: HoneyGUI V1.2.0', 'API 4: HoneyGUI V2.0.0'];
const PIXEL_MODES = ['ARGB8888', 'RGB565', 'ARGB4444', 'L8'];

const GITHUB_URL = 'https://github.com/realmcu/HoneyDesigner';
/** 扩展发布页：非 Chromium 浏览器读不到本地文件夹，这是可用的替代路径 */
const VSCODE_MARKETPLACE_URL =
    'https://marketplace.visualstudio.com/items?itemName=honeygui-visual-designer.honeygui-visual-designer';

interface ProjectLauncherProps {
    embed: boolean;
    onOpen(project: StoredProject): void;
}

function NewProjectForm({ onCreate, onCancel, onCreateInLocalFolder, hostFolders = false }: {
    onCreate(options: NewProjectOptions): Promise<void>;
    onCancel(): void;
    onCreateInLocalFolder(options: NewProjectOptions): Promise<void>;
    /** DSH 面板：本地文件夹由宿主创建（浏览器的目录选择器在跨源 iframe 里被禁） */
    hostFolders?: boolean;
}) {
    const [name, setName] = useState('NewProject');
    const [appId, setAppId] = useState('com.example.NewProject');
    const [resolution, setResolution] = useState('480X272');
    const [customWidth, setCustomWidth] = useState(480);
    const [customHeight, setCustomHeight] = useState(272);
    const [cornerRadius, setCornerRadius] = useState(20);
    const [targetEngine, setTargetEngine] = useState<'honeygui' | 'lvgl'>('honeygui');
    const [minSdk, setMinSdk] = useState(MIN_SDKS[0]);
    const [pixelMode, setPixelMode] = useState(PIXEL_MODES[0]);
    const [romfsBaseAddr, setRomfsBaseAddr] = useState(DEFAULT_ROMFS_BASE_ADDR);
    const [busy, setBusy] = useState(false);

    const nameValid = PROJECT_NAME_PATTERN.test(name);
    const finalResolution = resolution === 'custom' ? `${customWidth}X${customHeight}` : resolution;
    // File System Access API 仅在 Chromium 系浏览器可用；不可用时只能建在浏览器存储里。
    // DSH 面板里由宿主建文件夹，不依赖这个 API
    const canUseLocalFolder = hostFolders || isDirectoryAccessSupported();
    // 默认建在本地文件夹：只有磁盘上的文件，外部 AI 工具才能读写
    const [saveLocation, setSaveLocation] = useState<'directory' | 'browser'>(canUseLocalFolder ? 'directory' : 'browser');
    const inLocalFolder = canUseLocalFolder && saveLocation === 'directory';

    /** 当前表单值 → 新建选项；两个提交路径（浏览器存储 / 本地文件夹）共用 */
    const collectOptions = (): NewProjectOptions => ({
        name,
        appId: appId.trim(),
        resolution: finalResolution,
        cornerRadius,
        targetEngine,
        minSdk,
        pixelMode,
        romfsBaseAddr: romfsBaseAddr.trim() || undefined,
        locale: getWebLocale(),
    });

    const submit = async (e: React.FormEvent) => {
        e.preventDefault();
        if (!nameValid || !appId.trim() || busy) {
            return;
        }
        setBusy(true);
        try {
            // 目录选择器要求用户手势：这里同步调用到 showDirectoryPicker，中间不能先 await 别的
            const options = collectOptions();
            await (inLocalFolder ? onCreateInLocalFolder(options) : onCreate(options));
        } finally {
            setBusy(false);
        }
    };

    return (
        <form className="web-card web-form web-modal" onSubmit={submit} role="dialog" aria-label={t('New Project')}>
            <div className="hg-modal-head">
                <h2>{t('New Project')}</h2>
                <button className="hg-icon-btn" type="button" onClick={onCancel} aria-label={t('Cancel')} title={t('Cancel')}>
                    <X size={14} strokeWidth={1.6} aria-hidden="true" />
                </button>
            </div>
            <label className="web-field">
                <span className="web-field-label">{t('Project Name')}</span>
                <input className="web-input" value={name} onChange={e => setName(e.target.value)} autoFocus />
                {!nameValid && <span className="web-field-error">{t('Project name can only contain letters, numbers and underscores, and must start with a letter or underscore')}</span>}
            </label>
            <label className="web-field">
                <span className="web-field-label">APP ID</span>
                <input className="web-input" value={appId} onChange={e => setAppId(e.target.value)} placeholder="com.example.myapp" />
            </label>
            <div className="web-field-row">
                <label className="web-field">
                    <span className="web-field-label">{t('Resolution')}</span>
                    <select className="web-input" value={resolution} onChange={e => setResolution(e.target.value)}>
                        {RESOLUTIONS.map(r => <option key={r} value={r}>{r}</option>)}
                        <option value="custom">{t('Custom')}</option>
                    </select>
                </label>
                {resolution === 'custom' && (
                    <>
                        <label className="web-field">
                            <span className="web-field-label">{t('Width')}</span>
                            <input className="web-input" type="number" min={1} value={customWidth} onChange={e => setCustomWidth(Number(e.target.value) || 1)} />
                        </label>
                        <label className="web-field">
                            <span className="web-field-label">{t('Height')}</span>
                            <input className="web-input" type="number" min={1} value={customHeight} onChange={e => setCustomHeight(Number(e.target.value) || 1)} />
                        </label>
                    </>
                )}
            </div>
            <div className="web-field-row">
                <label className="web-field">
                    <span className="web-field-label">{t('Screen Shape')}</span>
                    <select className="web-input" value={cornerRadius} onChange={e => setCornerRadius(Number(e.target.value))}>
                        <option value={0}>{t('Rectangle')}</option>
                        <option value={-1}>{t('Circle')}</option>
                        <option value={20}>{t('Rounded {0}px', 20)}</option>
                        <option value={40}>{t('Rounded {0}px', 40)}</option>
                        <option value={60}>{t('Rounded {0}px', 60)}</option>
                    </select>
                </label>
                <label className="web-field">
                    <span className="web-field-label">{t('Target Engine')}</span>
                    <select className="web-input" value={targetEngine} onChange={e => setTargetEngine(e.target.value as 'honeygui' | 'lvgl')}>
                        <option value="honeygui">HoneyGUI</option>
                        <option value="lvgl">LVGL</option>
                    </select>
                </label>
            </div>
            <div className="web-field-row">
                <label className="web-field">
                    <span className="web-field-label">{t('Minimum SDK')}</span>
                    <select className="web-input" value={minSdk} onChange={e => setMinSdk(e.target.value)}>
                        {MIN_SDKS.map(sdk => <option key={sdk} value={sdk}>{sdk}</option>)}
                    </select>
                </label>
                <label className="web-field">
                    <span className="web-field-label">{t('Pixel Format')}</span>
                    <select className="web-input" value={pixelMode} onChange={e => setPixelMode(e.target.value)}>
                        {PIXEL_MODES.map(mode => <option key={mode} value={mode}>{mode}</option>)}
                    </select>
                </label>
            </div>
            <label className="web-field">
                <span className="web-field-label">{t('ROMFS Base Address')}</span>
                <input className="web-input" value={romfsBaseAddr} onChange={e => setRomfsBaseAddr(e.target.value)} placeholder={DEFAULT_ROMFS_BASE_ADDR} />
            </label>
            {canUseLocalFolder && (
                <label className="web-field">
                    <span className="web-field-label">{t('Save Location')}</span>
                    <select className="web-input" value={saveLocation} onChange={e => setSaveLocation(e.target.value as 'directory' | 'browser')}>
                        <option value="directory">{t('Local folder (recommended)')}</option>
                        <option value="browser">{t('This browser')}</option>
                    </select>
                    <span className="hg-import-hint">
                        {inLocalFolder
                            ? t('AI tools can read and edit the project files directly. Next, choose where to save it; a "{0}" folder is created there.', projectFolderName(name))
                            : t('Files kept in the browser cannot be reached by AI tools or other programs. You can move the project to a local folder later.')}
                    </span>
                </label>
            )}
            <div className="web-modal-actions">
                <button type="submit" className="web-button primary" disabled={!nameValid || !appId.trim() || busy}>
                    {inLocalFolder ? t('Choose Location and Create') : t('Create')}
                </button>
                <button type="button" className="web-button" onClick={onCancel}>{t('Cancel')}</button>
            </div>
        </form>
    );
}

/** 相对时间；只用现有 updatedAt 字段，不补造数据 */
function formatRelativeTime(timestamp: number, locale: WebLocale): string {
    const diff = Date.now() - timestamp;
    const minute = 60_000;
    const hour = 60 * minute;
    const day = 24 * hour;
    if (diff < minute) {
        return t('Just now');
    }
    if (diff < hour) {
        return t('{0} min ago', Math.floor(diff / minute));
    }
    if (diff < day) {
        return t('{0} h ago', Math.floor(diff / hour));
    }
    if (diff < 2 * day) {
        return t('Yesterday');
    }
    return new Date(timestamp).toLocaleDateString(locale === 'zh-cn' ? 'zh-CN' : 'en', { month: 'short', day: 'numeric' });
}

/** 六边形 Logo：沿用站点图标轮廓，配色换成品牌琥珀 */
function BrandMark() {
    return (
        <svg className="hg-brand-mark" viewBox="0 0 32 32" fill="none" aria-hidden="true">
            <path d="M16 2.6 27.6 9.3v13.4L16 29.4 4.4 22.7V9.3L16 2.6Z" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" />
            <path d="M16 10.4 21.8 13.7v6.6L16 23.6 10.2 20.3v-6.6L16 10.4Z" fill="currentColor" />
        </svg>
    );
}

/**
 * 预览代码块。内容取自真实生成结果（gui_img_create_from_fs 系列），不展示虚构的构建输出。
 * hl 的数字是高亮行的出场序号，决定它与左侧按钮辉光的联动时序。
 */
const PREVIEW_CODE: ReadonlyArray<{ text: string; hl?: number; caret?: boolean }> = [
    { text: 'gui_view_create(' },
    { text: '  gui_obj_get_root(),' },
    { text: '  "dashboardMainView",' },
    { text: '  0, 0, 0, 0);' },
    { text: 'start_engine = gui_rect_create(', hl: 0 },
    { text: '  view, "start_engine",', hl: 1 },
    { text: '  24, 132, 84, 26,', hl: 2, caret: true },
    { text: '  13, gui_rgba(245,179,36,36));' },
    { text: 'gui_rect_set_stroke(start_engine,' },
    { text: '  1.5f, gui_rgb(245, 179, 36));' },
    { text: 'gui_rect_set_glow(start_engine,' },
    { text: '  gui_rgba(245,179,36,90), 12);' },
];

/**
 * 预览里的组件栏，三个图标只表示"从组件库把控件拖到画布上"的节奏，
 * 不与右侧代码行一一对应：代码区内容取自真实生成结果，不为了凑动效而虚构。
 */
const PREVIEW_RAIL = [Square, Circle, RectangleHorizontal];

/** 编排共 4 步：三个控件各落位一步，第四步点亮按钮辉光与代码光标 */
const PREVIEW_FINAL_STEP = 4;

/**
 * 设计与代码对应预览。
 * 步骤由 JS 推进、视觉过渡交给 CSS transition，鼠标进入时从第一步重播。
 * 初始与结束都停在终态，所以静态渲染（含 prefers-reduced-motion）就是最终对照图。
 */
function DesignCodePreview({ compact = false }: { compact?: boolean }) {
    const [step, setStep] = useState(PREVIEW_FINAL_STEP);
    const [run, setRun] = useState(0);

    useEffect(() => {
        const reduced = globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
        if (reduced) {
            setStep(PREVIEW_FINAL_STEP);
            return;
        }
        let current = PREVIEW_FINAL_STEP;
        // tsconfig.web 里 setTimeout 返回的是 Node 的 Timeout 而不是 number，别写死成 0
        let timer: ReturnType<typeof globalThis.setTimeout> | undefined;
        const tick = () => {
            current = current >= PREVIEW_FINAL_STEP ? 0 : current + 1;
            setStep(current);
            // 一轮走完在终态多停一会儿，其余步骤节奏一致
            timer = globalThis.setTimeout(tick, current === PREVIEW_FINAL_STEP ? 2800 : 780);
        };
        timer = globalThis.setTimeout(tick, 1200);
        return () => globalThis.clearTimeout(timer);
    }, [run]);

    return (
        <div
            className={`hg-preview${compact ? ' hg-preview--compact' : ''}`}
            aria-label={t('Design and code side by side')}
            onMouseEnter={() => setRun(value => value + 1)}
        >
            <div className="hg-preview-head">
                <span className="hg-preview-dots" aria-hidden="true"><i /><i /><i /></span>
                <span className="hg-preview-file">src/ui/dashboardMain.c</span>
                <span className="hg-preview-engine">HONEYGUI</span>
            </div>
            <div className="hg-preview-body">
                <div className="hg-preview-canvas">
                    <div className="hg-preview-rail" aria-hidden="true">
                        {PREVIEW_RAIL.map((Icon, index) => (
                            <span key={index} className="hg-rail-item" data-lit={step >= index + 1}>
                                <Icon size={13} strokeWidth={1.6} />
                            </span>
                        ))}
                    </div>
                    <div className="hg-device">
                        <div className="hg-device-clock">14:51</div>
                        <svg
                            className="hg-device-ring"
                            data-lit={step >= 1}
                            viewBox="0 0 76 76" fill="none" aria-hidden="true"
                        >
                            <circle cx="38" cy="38" r="31" stroke="var(--hg-ring-track)" strokeWidth="6" />
                            <circle
                                cx="38" cy="38" r="31"
                                stroke="var(--hg-amber)" strokeWidth="6" strokeLinecap="round"
                                strokeDasharray="140 195" transform="rotate(-90 38 38)"
                            />
                        </svg>
                        <div className="hg-device-pct" data-lit={step >= 2}>72%</div>
                        <div className="hg-device-btn" data-lit={step >= 3} data-glow={step >= PREVIEW_FINAL_STEP}>Start</div>
                    </div>
                </div>
                <div className="hg-preview-code">
                    <div className="hg-code-caption">{t('Button in code')}</div>
                    {PREVIEW_CODE.map(line => {
                        const highlighted = line.hl !== undefined;
                        return (
                            <div
                                key={line.text}
                                className={`hg-code-line${highlighted ? ' hg-code-line--hl' : ''}`}
                                data-lit={highlighted ? step >= line.hl! + 2 : undefined}
                            >
                                {highlighted && <span className="hg-code-mark" />}
                                {line.text}
                                {line.caret && step >= PREVIEW_FINAL_STEP && (
                                    <span className="hg-code-caret" aria-hidden="true" />
                                )}
                            </div>
                        );
                    })}
                </div>
            </div>
        </div>
    );
}

function SampleCard({ example, busy, onOpen }: {
    example: WebExample;
    busy: boolean;
    onOpen(): void;
}) {
    const [thumbMissing, setThumbMissing] = useState(false);
    return (
        <button className="hg-sample" type="button" disabled={busy} onClick={onOpen}>
            <span className="hg-sample-thumb">
                {thumbMissing ? (
                    <ImageIcon className="hg-sample-thumb-empty" size={28} strokeWidth={1.2} aria-hidden="true" />
                ) : (
                    <img
                        src={new URL(example.thumbnail, document.baseURI).toString()}
                        alt=""
                        loading="lazy"
                        onError={() => setThumbMissing(true)}
                    />
                )}
            </span>
            <span className="hg-sample-info">
                <span className="hg-sample-info-top">
                    <span className="hg-sample-name">{example.name}</span>
                    <span className="hg-sample-tag">{t(example.tagKey)}</span>
                </span>
                <span className="hg-sample-desc">{t(example.descriptionKey)}</span>
                <span className="hg-sample-open">
                    {busy ? t('Loading...') : t(example.archive ? 'Open Example' : 'Download from GitHub')}
                    {!busy && (example.archive
                        ? <ArrowRight size={13} strokeWidth={1.6} aria-hidden="true" />
                        : <Github size={13} strokeWidth={1.6} aria-hidden="true" />)}
                </span>
            </span>
        </button>
    );
}

/**
 * 页面是否由本机宿主服务提供（DSH 插件面板）。
 * 判据是同源 `/api/health` 能否答上来——纯静态托管没有这个端点。
 */
async function hostPickerAvailable(): Promise<boolean> {
    try {
        const response = await fetch('/api/health', { cache: 'no-store' });
        if (!response.ok) {
            return false;
        }
        const body = await response.json() as { ok?: boolean; dist?: boolean };
        return body?.ok === true && body.dist === true;
    } catch {
        return false;
    }
}

export function ProjectLauncher({ embed, onOpen }: ProjectLauncherProps) {
    const [projects, setProjects] = useState<StoredProject[] | undefined>();
    const [summaries, setSummaries] = useState<Record<string, ProjectSummary | undefined>>({});
    const [creating, setCreating] = useState(false);
    const [error, setError] = useState<string | undefined>();
    const [locale, setLocaleState] = useState<WebLocale>(getWebLocale());
    const [loadingExample, setLoadingExample] = useState<string | null>(null);
    const [importingFromGitHub, setImportingFromGitHub] = useState(false);
    /** 从示例卡片进入 GitHub 弹框时预填的模板地址 */
    const [githubInitialUrl, setGithubInitialUrl] = useState<string | undefined>();
    const zipInputRef = useRef<HTMLInputElement>(null);
    /** 「导入」菜单：外部来源（Git 仓库 / ZIP 链接 / 本地文件）统一收在这里 */
    const [importMenuOpen, setImportMenuOpen] = useState(false);
    const importMenuRef = useRef<HTMLDivElement>(null);
    /**
     * 面板（embed=1）里的「打开本地文件夹」：浏览器的 showDirectoryPicker 在跨源
     * iframe 里被禁，宿主原生对话框在这台机器上实测不显示（点了什么也不弹）。
     * 所以面板里改用宿主 fs 列目录（GET /api/browse）+ 这个弹窗，位置和观感保持原样。
     */
    const [picker, setPicker] = useState<{ path: string; parent: string | null; roots?: Array<{ name: string; path: string }>; entries: Array<{ name: string; path: string; isProject: boolean }> } | undefined>();
    const [pickerBusy, setPickerBusy] = useState(false);
    const [pickerError, setPickerError] = useState<string | undefined>();
    /**
     * 目录选择器的用途：open = 打开已有工程（选含 project.json 的文件夹）；
     * create = 面板里新建工程时选保存位置（在所选文件夹下建以工程名命名的子文件夹）。
     */
    const [pendingCreate, setPendingCreate] = useState<NewProjectOptions | undefined>();

    // 菜单点外部或按 Esc 关闭；只有展开时才挂监听
    useEffect(() => {
        if (!importMenuOpen) {
            return;
        }
        const onPointerDown = (event: MouseEvent) => {
            if (!importMenuRef.current?.contains(event.target as Node)) {
                setImportMenuOpen(false);
            }
        };
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.key === 'Escape') {
                setImportMenuOpen(false);
            }
        };
        document.addEventListener('mousedown', onPointerDown);
        document.addEventListener('keydown', onKeyDown);
        return () => {
            document.removeEventListener('mousedown', onPointerDown);
            document.removeEventListener('keydown', onKeyDown);
        };
    }, [importMenuOpen]);

    const loadSummaries = (list: StoredProject[]) => {
        void Promise.all(list.map(async project => [project.id, await readProjectSummary(project)] as const))
            .then(entries => setSummaries(Object.fromEntries(entries)));
    };

    // DSH 面板里，本地已删除的工程目录不再留在最近工程里（只移除记录）
    const refresh = () => listProjects()
        .then(list => (embed ? pruneMissingRemoteProjects(list) : list))
        .then(list => {
            setProjects(list);
            loadSummaries(list);
        })
        .catch(err => setError(String(err)));

    useEffect(() => {
        void refresh();
    }, []);

    const changeLocale = (next: WebLocale) => {
        setWebLocale(next);
        setLocale(next);
        document.documentElement.lang = next === 'zh-cn' ? 'zh-CN' : 'en';
        setLocaleState(next);
    };

    /**
     * 把一组工程文件落进浏览器存储并打开。
     *
     * 所有导入入口（新建 / ZIP / 示例 / GitHub）都走这里，保证同一套提交语义：
     * 先写文件、再写工程记录，任一步失败就删掉**本次新工程 ID** 下的全部写入，
     * 不会留下「最近工程里有、文件却是空的」这种半成品，也不会碰到已有工程。
     */
    const persistProject = async (
        name: string,
        files: Map<string, Uint8Array>,
        source?: Pick<StoredProject, 'sourceUrl' | 'sourceKey' | 'sourceRevision'>
    ): Promise<StoredProject> => {
        const project: StoredProject = {
            id: createProjectId(),
            name,
            mode: 'browser',
            updatedAt: Date.now(),
            ...source,
        };
        try {
            await writeBrowserFiles(project.id, files);
            await saveProjectRecord(project);
        } catch (err) {
            // 回滚只针对这个新 id；失败也不能影响打开流程之外的已有工程
            await discardProject(project.id).catch(() => undefined);
            throw err;
        }
        onOpen(project);
        return project;
    };

    const createProject = async (options: NewProjectOptions) => {
        try {
            await persistProject(options.name, scaffoldProject(options));
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        }
    };

    const importZip = async (file: File) => {
        setError(undefined);
        try {
            const imported = importProjectZip(file.name, new Uint8Array(await file.arrayBuffer()));
            await persistProject(imported.name, imported.files);
        } catch (err) {
            setError(t('Import failed: {0}', err instanceof Error ? err.message : String(err)));
        }
    };

    const openExample = async (example: WebExample) => {
        if (loadingExample) return;
        setError(undefined);
        // 没有内置包的模板走 GitHub 下载流程（已下载过时弹框会提示直接打开）
        if (!example.archive) {
            setGithubInitialUrl(example.url);
            setImportingFromGitHub(true);
            return;
        }
        setLoadingExample(example.id);
        try {
            const response = await fetch(new URL(example.archive, document.baseURI));
            if (!response.ok) throw new Error(`${response.status} ${response.statusText}`);
            const imported = importProjectZip(example.archive, new Uint8Array(await response.arrayBuffer()));
            // 来源标识让示例默认用完整仿真：CI 预编译过，未修改时不需要下载编译器
            await persistProject(imported.name, imported.files, { sourceKey: exampleSourceKey(example.id) });
        } catch (err) {
            setError(t('Example could not be opened: {0}', err instanceof Error ? err.message : String(err)));
        } finally {
            setLoadingExample(null);
        }
    };

    /**
     * GitHub 导入：落库失败向上抛，由弹框显示并允许重试。
     * 覆盖已有副本时沿用原工程 ID，最近工程里仍是同一条记录，不会多出一份。
     */
    const importFromGitHub = async (result: GitHubImportResult) => {
        const source = { sourceUrl: result.sourceUrl, sourceKey: result.sourceKey, sourceRevision: result.sourceRevision };
        if (result.replace) {
            const project: StoredProject = { ...result.replace, name: result.name, updatedAt: Date.now(), ...source };
            await replaceBrowserProject(project, result.files);
            setImportingFromGitHub(false);
            onOpen(project);
            return;
        }
        await persistProject(result.name, result.files, source);
        setImportingFromGitHub(false);
    };

/** GitHub 下载后写进用户事先选好的保存位置；失败向上抛，由弹框显示并允许重试 */
    const importFromGitHubToFolder = async (result: GitHubImportResult, parent: FileSystemDirectoryHandle) => {
        const source = { sourceUrl: result.sourceUrl, sourceKey: result.sourceKey, sourceRevision: result.sourceRevision };
        await writeProjectToFolder(parent, result.name, result.files, source);
        setImportingFromGitHub(false);
    };

    /**
     * 同一来源只认浏览器副本：「重新下载并覆盖」只能替换浏览器存储；
     * 存到本地文件夹的副本由用户自己选目录，不参与去重
     */
    const findGitHubCopy = async (sourceKey: string) => {
        const list = await listProjects();
        return list.find(project => project.mode === 'browser' && project.sourceKey === sourceKey);
    };

    /**
     * 在保存位置 parent 下建以工程名命名的子目录，把工程文件写进去并打开。
     *
     * 与 persistProject 的区别只在落盘位置：文件直接写进真实目录，而不是 IndexedDB。
     * 这是让外部 AI 工具能参与网页版工程的前提——浏览器存储里的文件在磁盘上不存在，
     * 任何外部工具都读不到。同名文件夹已存在等错误向上抛，由调用方显示。
     */
    const writeProjectToFolder = async (
        parent: FileSystemDirectoryHandle,
        name: string,
        files: Map<string, Uint8Array>,
        source?: Pick<StoredProject, 'sourceUrl' | 'sourceKey' | 'sourceRevision'>
    ): Promise<StoredProject> => {
        const handle = await createProjectFolderIn(parent, name);
        await writeDirectoryFiles(handle, files);
        const project: StoredProject = {
            id: createProjectId(),
            name,
            mode: 'directory',
            updatedAt: Date.now(),
            handle,
            ...source,
        };
        // 记录写失败时磁盘上的文件已经建好，可再从「打开本地文件夹」进入
        await saveProjectRecord(project);
        onOpen(project);
        return project;
    };

    const createProjectInLocalFolder = async (options: NewProjectOptions) => {
        setError(undefined);
        try {
            // 目录选择器要求用户手势，所以第一个 await 必须就是 pickProjectDirectory
            const parent = await pickProjectDirectory();
            if (!parent) {
                return;
            }
            await writeProjectToFolder(parent, options.name, scaffoldProject(options));
            setCreating(false);
        } catch (err) {
            setError(folderErrorMessage(err));
        }
    };

    /** 写本地文件夹被打断时换成可执行的建议（见 folderErrors.ts）；其余错误照旧显示 */
    const folderErrorMessage = (err: unknown): string =>
        describeFolderError(err) ?? (err instanceof Error ? err.message : String(err));

    /**
     * 在所选保存位置下建工程子目录；同名文件夹已存在且非空时报错，
     * 不把工程文件混进已有内容里
     */
    const createProjectFolderIn = async (parent: FileSystemDirectoryHandle, name: string) => {
        const folderName = projectFolderName(name);
        const handle = await createProjectDirectory(parent, folderName);
        if (!handle) {
            throw new Error(t('A folder named "{0}" already exists in "{1}". Choose another location or rename the project.', folderName, parent.name));
        }
        return handle;
    };

    /**
     * 把浏览器存储里的工程迁移到本地文件夹。
     *
     * 迁移后文件在真实目录里，外部 AI 工具才能读写；原 IndexedDB 记录随工程记录一起删除，
     * 避免同一工程出现两份副本、后续编辑进了浏览器而 AI 看不到。磁盘写入成功后才改记录，
     * 中途失败时浏览器副本保持完好。
     */
    const moveToLocalFolder = async (project: StoredProject) => {
        setError(undefined);
        try {
            const parent = await pickProjectDirectory();
            if (!parent) {
                return;
            }
            const files = await readBrowserFiles(project);
            if (files.size === 0) {
                setError(t('This project has no files to move.'));
                return;
            }
            const handle = await createProjectFolderIn(parent, project.name);
            await writeDirectoryFiles(handle, files);
            const moved: StoredProject = {
                id: createProjectId(),
                name: project.name,
                mode: 'directory',
                updatedAt: Date.now(),
                handle,
                sourceUrl: project.sourceUrl,
                sourceKey: project.sourceKey,
                sourceRevision: project.sourceRevision,
            };
            await saveProjectRecord(moved);
            // 磁盘已有副本，再保留浏览器副本只会让两边分叉
            await deleteProject(project.id).catch(() => undefined);
            await refresh();
        } catch (err) {
            setError(folderErrorMessage(err));
        }
    };

    /** 面板内目录选择器：用宿主的 /api/browse 列目录 */
    const loadBrowse = async (target?: string) => {
        setPickerBusy(true);
        setPickerError(undefined);
        try {
            const query = target ? `?path=${encodeURIComponent(target)}` : '';
            const response = await fetch(`/api/browse${query}`, { cache: 'no-store' });
            const body = await response.json() as {
                ok?: boolean;
                path?: string;
                parent?: string | null;
                roots?: Array<{ name: string; path: string }>;
                entries?: Array<{ name: string; path: string; isProject: boolean }>;
                error?: { message?: string } | string;
            };
            if (!response.ok || body?.ok !== true || !body.path) {
                const message = typeof body?.error === 'string' ? body.error : body?.error?.message;
                setPickerError(message || t('Cannot read that folder.'));
                return;
            }
            setPicker({ path: body.path, parent: body.parent ?? null, roots: body.roots ?? [], entries: body.entries ?? [] });
        } catch (err) {
            setPickerError(err instanceof Error ? err.message : String(err));
        } finally {
            setPickerBusy(false);
        }
    };

    /**
     * 选定当前目录：直接进入画布，不重载页面。
     * 进入后 WebApp 会把它记进最近工程，并通知外层插件（插件按会话记住这个工程）。
     */
    const usePickedFolder = (folder: string) => {
        setPicker(undefined);
        onOpen(remoteProjectOf(folder));
    };

    /**
     * 面板里新建工程（保存到本地文件夹）：浏览器的目录选择器在跨源 iframe 里被禁，
     * 所以先关掉表单、用宿主列目录的选择器挑保存位置，选好后由宿主写盘（见 createInPickedFolder）。
     */
    const createProjectViaHost = async (options: NewProjectOptions) => {
        setError(undefined);
        setPendingCreate(options);
        setCreating(false);
        setPicker(undefined);
        await loadBrowse();
    };

    /** 在选择器当前所在的文件夹下新建工程，成功后直接进入画布 */
    const createInPickedFolder = async (parent: string) => {
        const options = pendingCreate;
        if (!options) {
            return;
        }
        setPickerBusy(true);
        setPickerError(undefined);
        try {
            const files = [...scaffoldProject(options)].map(([relative, data]) => ({ path: relative, base64: encodeBase64(data) }));
            const response = await fetch('/api/create-project', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ parent, name: options.name, files }),
            });
            const body = await response.json() as { ok?: boolean; path?: string; error?: { code?: string; message?: string } };
            if (!response.ok || body.ok !== true || !body.path) {
                setPickerError(body.error?.code === 'ALREADY_EXISTS'
                    ? t('A folder named "{0}" already exists in "{1}". Choose another location or rename the project.', options.name, parent)
                    : body.error?.message || t('Cannot create the project here.'));
                return;
            }
            setPendingCreate(undefined);
            setPicker(undefined);
            onOpen(remoteProjectOf(body.path));
        } catch (err) {
            setPickerError(err instanceof Error ? err.message : String(err));
        } finally {
            setPickerBusy(false);
        }
    };

    const closePicker = () => {
        setPicker(undefined);
        setPickerError(undefined);
        // 取消选位置：回到表单，已填的内容不丢
        if (pendingCreate) {
            setPendingCreate(undefined);
            setCreating(true);
        }
    };

    const openDirectory = async () => {
        setError(undefined);
        if (embed) {
            // 面板里：打开宿主列目录的弹窗（浏览器 API 被跨源禁用，原生框不显示）
            setPicker(undefined);
            void loadBrowse();
            return;
        }
        try {
            const handle = await pickProjectDirectory();
            if (!handle) {
                return;
            }
            if (!(await directoryContainsProject(handle))) {
                setError(t('The selected folder does not contain project.json'));
                return;
            }
            const project: StoredProject = { id: createProjectId(), name: handle.name, mode: 'directory', updatedAt: Date.now(), handle };
            await saveProjectRecord(project);
            onOpen(project);
        } catch (err) {
            setError(folderErrorMessage(err));
        }
    };

    const removeProject = async (project: StoredProject) => {
        // 本地文件夹（含 DSH 面板里宿主托管的）只移出列表，文件不动
        const message = project.mode === 'directory' || project.mode === 'remote'
            ? t('Remove "{0}" from the list? Files in the local folder are not deleted.', project.name)
            : t('Delete project "{0}"? This cannot be undone.', project.name);
        if (!globalThis.confirm(message)) {
            return;
        }
        await deleteProject(project.id);
        await refresh();
    };

    const clearHistory = async (list: StoredProject[]) => {
        if (!globalThis.confirm(t('Clear the recent project list? Project files are not deleted.'))) {
            return;
        }
        try {
            // 只移除历史记录，工程文件保留（本地文件夹不动，浏览器中的文件也不删）
            await clearProjectHistory(list);
            await refresh();
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        }
    };

    const hasDirectoryAccess = isDirectoryAccessSupported();
    /**
     * 面板（embed=1）里也保留「打开本地文件夹」入口：点击时改由宿主弹系统对话框
     * （win32 + loopback 时挂的是 native 能力），而不是浏览器的 showDirectoryPicker。
     */
    const canOpenLocalFolder = hasDirectoryAccess;
    const hasRecent = (projects?.length ?? 0) > 0;

    // 三个入口按「工程在哪儿」划分，而不是主次：
    //   新建工程   —— 本地什么都没有，从零开始
    //   打开本地   —— 磁盘上已经有工程；与新建并列可见，因为"工程留在本地"本身就是卖点
    //   导入 ▾     —— 工程在别人那里（Git 仓库 / ZIP 链接 / ZIP 文件），来源多样且低频，收进菜单
    const entryActions = (
        <div className="hg-actions">
            <button className="hg-btn hg-btn--primary" type="button" onClick={() => setCreating(true)}>
                <Plus size={15} strokeWidth={2} aria-hidden="true" />
                {t('New Project')}
            </button>
            {canOpenLocalFolder ? (
                <button className="hg-btn hg-btn--ghost" type="button" onClick={openDirectory}>
                    <Folder size={16} strokeWidth={1.5} aria-hidden="true" />
                    {t('Open Local Folder')}
                </button>
            ) : (
                // 非 Chromium 没有 File System Access，置灰按钮等于告诉用户"这工具不能用"，
                // 换成一条可点、可读的替代路径
                <a
                    className="hg-btn hg-btn--ghost"
                    href={VSCODE_MARKETPLACE_URL}
                    target="_blank"
                    rel="noreferrer"
                >
                    <ExternalLink size={15} strokeWidth={1.5} aria-hidden="true" />
                    {t('Open in VS Code')}
                </a>
            )}

            <div className="hg-import-menu" ref={importMenuRef}>
                <button
                    className="hg-btn hg-btn--ghost"
                    type="button"
                    aria-haspopup="menu"
                    aria-expanded={importMenuOpen}
                    onClick={() => setImportMenuOpen(open => !open)}
                >
                    <Download size={15} strokeWidth={1.5} aria-hidden="true" />
                    {t('Import')}
                    <ChevronDown
                        className="hg-import-caret"
                        data-open={importMenuOpen}
                        size={13}
                        strokeWidth={1.8}
                        aria-hidden="true"
                    />
                </button>
                {importMenuOpen && (
                    <div className="hg-import-items" role="menu">
                        <button
                            className="hg-import-item"
                            type="button"
                            role="menuitem"
                            onClick={() => {
                                setImportMenuOpen(false);
                                setGithubInitialUrl(undefined);
                                setImportingFromGitHub(true);
                            }}
                        >
                            <Github size={15} strokeWidth={1.5} aria-hidden="true" />
                            <span className="hg-import-text">
                                <span className="hg-import-name">{t('From GitHub or Gitee')}</span>
                                <span className="hg-import-desc">{t('Clone an official example, or paste a repository URL')}</span>
                            </span>
                        </button>
                        <button
                            className="hg-import-item"
                            type="button"
                            role="menuitem"
                            onClick={() => {
                                setImportMenuOpen(false);
                                zipInputRef.current?.click();
                            }}
                        >
                            <FileArchive size={15} strokeWidth={1.5} aria-hidden="true" />
                            <span className="hg-import-text">
                                <span className="hg-import-name">{t('From a local file')}</span>
                                <span className="hg-import-desc">{t('Pick a .zip on this computer')}</span>
                            </span>
                        </button>
                    </div>
                )}
            </div>

            <input
                ref={zipInputRef}
                type="file"
                accept=".zip"
                hidden
                onChange={e => {
                    const file = e.target.files?.[0];
                    e.target.value = '';
                    if (file) {
                        void importZip(file);
                    }
                }}
            />
            {!hasDirectoryAccess && (
                <p className="hg-actions-hint">
                    {t('This browser cannot open a local folder directly. Use Chrome or Edge, or the VS Code extension.')}
                </p>
            )}
        </div>
    );

    // 只在有历史时渲染（见下方布局），所以不再需要加载中与空状态。
    // JSX 在这里就会求值，projects 还没取回时必须给空列表，否则首帧会抛错
    const recentProjects = projects ?? [];
    const recentSection = (
        <section className="hg-block hg-recent">
            <div className="hg-block-head">
                <h2 className="hg-block-title">{t('Recent Projects')}</h2>
                <button className="hg-clear" type="button" onClick={() => void clearHistory(recentProjects)}>
                    {t('Clear History')}
                </button>
            </div>
            <ul className="hg-recent-list">
                {recentProjects.map(project => {
                    const summary = summaries[project.id];
                    // 与设计稿一致：只显示入口文件名与画布尺寸，不把 ui/ 目录前缀铺进列表
                    const meta = [
                        summary?.mainHmlFile?.split('/').pop() ?? 'project.json',
                        summary?.resolution?.replace(/X/i, '×'),
                    ].filter(Boolean).join(' · ');
                    return (
                        <li key={project.id} className="hg-recent-item">
                            <button className="hg-recent-open" type="button" onClick={() => onOpen(project)}>
                                <span className="hg-recent-icon">
                                    <Folder size={15} strokeWidth={1.5} aria-hidden="true" />
                                </span>
                                <span className="hg-recent-col">
                                    <span className="hg-recent-name" title={project.name}>{project.name}</span>
                                    <span className="hg-recent-meta" title={meta}>{meta}</span>
                                </span>
                                <span className="hg-recent-time">{formatRelativeTime(project.updatedAt, locale)}</span>
                                <ChevronRight className="hg-recent-chev" size={14} strokeWidth={1.6} aria-hidden="true" />
                            </button>
                            {project.mode === 'browser' && hasDirectoryAccess && (
                                <button
                                    className="hg-recent-move"
                                    type="button"
                                    title={t('Move to a local folder')}
                                    aria-label={t('Move to a local folder')}
                                    onClick={() => void moveToLocalFolder(project)}
                                >
                                    <FolderInput size={13} strokeWidth={1.6} aria-hidden="true" />
                                </button>
                            )}
                            {/* 图标按钮不占行内布局宽度：绝对定位在行尾，悬停或聚焦时才显示，避免层级变大 */}
                            <button
                                className="hg-recent-remove"
                                type="button"
                                title={project.mode === 'browser' ? t('Delete') : t('Remove')}
                                aria-label={project.mode === 'browser' ? t('Delete') : t('Remove')}
                                onClick={() => void removeProject(project)}
                            >
                                <X size={13} strokeWidth={1.6} aria-hidden="true" />
                            </button>
                        </li>
                    );
                })}
            </ul>
        </section>
    );

    const samplesSection = (
        <section className="hg-block hg-samples">
            <div className="hg-block-head">
                <div className="hg-block-head-left">
                    <h2 className="hg-block-title">{t('Example Projects')}</h2>
                    <span className="hg-block-desc">{t('Complete projects, ready to run')}</span>
                </div>
                <a className="hg-block-link" href={GITHUB_URL} target="_blank" rel="noreferrer">
                    {t('View all on GitHub')}
                    <ArrowUpRight size={13} strokeWidth={1.5} aria-hidden="true" />
                </a>
            </div>
            <div className="hg-sample-grid">
                {WEB_EXAMPLES.map(example => (
                    <SampleCard
                        key={example.id}
                        example={example}
                        busy={loadingExample === example.id}
                        onOpen={() => void openExample(example)}
                    />
                ))}
                {/*
                  * 5 张示例排成 3+2 时第二行空一格，会被读成「少了一张」。这一格放行动入口：
                  * 能打开本地文件夹就打开，否则（非 Chromium）退回导入 ZIP，同一个位置始终可用。
                  */}
                <button
                    className="hg-sample hg-sample--start"
                    type="button"
                    onClick={() => (canOpenLocalFolder ? void openDirectory() : zipInputRef.current?.click())}
                >
                    <span className="hg-sample-start-icon" aria-hidden="true">
                        <Plus size={20} strokeWidth={1.6} />
                    </span>
                    <span className="hg-sample-name">{t('Start from your own project')}</span>
                    <span className="hg-sample-desc">
                        {canOpenLocalFolder
                            ? t('Open a folder that contains project.json')
                            : t('Import a project ZIP from this computer')}
                    </span>
                </button>
            </div>
        </section>
    );

    return (
        <div className={`hg-shell${hasRecent ? ' hg-shell--recent' : ''}${embed ? ' hg-shell--embed' : ''}`}>
            <header className="hg-topbar-outer">
                <div className="hg-rail hg-topbar">
                    <div className="hg-brand">
                        <BrandMark />
                        <span className="hg-brand-name">HoneyDesigner</span>
                    </div>
                    <div className="hg-top-actions">
                        <label className="hg-lang">
                            <span className="hg-visually-hidden">{t('Language')}</span>
                            <select value={locale} onChange={e => changeLocale(e.target.value as WebLocale)}>
                                <option value="en">English</option>
                                <option value="zh-cn">简体中文</option>
                            </select>
                            <ChevronDown size={12} strokeWidth={1.6} aria-hidden="true" />
                        </label>
                        <a
                            className="hg-icon-btn"
                            href={GITHUB_URL}
                            target="_blank"
                            rel="noreferrer"
                            aria-label={t('GitHub repository')}
                            title={t('GitHub repository')}
                        >
                            <Github size={15} strokeWidth={1.5} aria-hidden="true" />
                        </a>
                    </div>
                </div>
            </header>

            <main className="hg-rail hg-content">
                {error && <div className="hg-banner hg-banner--error" role="alert">{error}</div>}

                {creating ? (
                    <NewProjectForm
                        onCreate={createProject}
                        onCancel={() => setCreating(false)}
                        onCreateInLocalFolder={embed ? createProjectViaHost : createProjectInLocalFolder}
                        hostFolders={embed}
                    />
                ) : importingFromGitHub ? (
                    <GitHubImportDialog
                        initialUrl={githubInitialUrl}
                        onCancel={() => setImportingFromGitHub(false)}
                        onImport={importFromGitHub}
                        onImportToFolder={canOpenLocalFolder ? importFromGitHubToFolder : undefined}
                        findExisting={findGitHubCopy}
                        onOpenExisting={project => {
                            setImportingFromGitHub(false);
                            onOpen(project);
                        }}
                    />
                ) : (
                    <>
                        <section className={`hg-hero${hasRecent ? ' hg-hero--compact' : ''}`}>
                            <div className="hg-hero-copy">
                                <div className="hg-eyebrow">
                                    <span className="hg-eyebrow-dot" aria-hidden="true" />
                                    <span className="hg-eyebrow-text">{t('HONEYGUI · Visual Designer')}</span>
                                </div>

                                {hasRecent ? (
                                    <>
                                        <h1 className="hg-headline hg-headline--compact">{t('Start designing a HoneyGUI interface')}</h1>
                                        <p className="hg-lede">{t('Pick up where you left off, or start something new from an example.')}</p>
                                    </>
                                ) : (
                                    <>
                                        <h1 className="hg-headline hg-headline--full">
                                            <span className="hg-headline-line">{t('Drag a HoneyGUI interface together,')}</span>
                                            <span className="hg-headline-line hg-headline-line--accent">{t('get the matching C code.')}</span>
                                        </h1>
                                        {/*
                                          * 标题讲动作（拖 → 得到 C 代码），副标题讲省掉了什么，两句不重复「生成代码」。
                                          * 第一句只说「看效果不用烧录」——不能写成「不用烧录」，否则和第二句的边界说明矛盾。
                                          * 第二句是边界说明，单列一行，弱于第一句
                                          */}
                                        <p className="hg-lede">
                                            {t('See it run in the browser as you edit, with no toolchain to install and no board to flash.')}
                                            <br />
                                            <span className="hg-lede-note">
                                                {t('Flashing to a board needs the VS Code extension.')}
                                            </span>
                                        </p>
                                    </>
                                )}

                                {entryActions}
                            </div>
                            <DesignCodePreview compact={hasRecent} />
                        </section>

                        {/*
                          * 没有历史时不显示「最近工程」：它只剩一个空状态虚线框，
                          * 和示例网格末尾的「从你的工程开始」隔得太近，是重复的行动入口。
                          * 加载中（projects 尚未取回）也不显示，免得框一闪而过
                          */}
                        {hasRecent ? (
                            <>
                                {recentSection}
                                {samplesSection}
                            </>
                        ) : samplesSection}
                    </>
                )}
            </main>
            {picker !== undefined && (
                <div
                    role="dialog"
                    aria-label={pendingCreate ? t('Choose where to save the project') : t('Choose a project folder')}
                    style={{ position: 'fixed', inset: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', background: 'rgba(0,0,0,.45)', zIndex: 60, padding: 16 }}
                >
                    <div className="web-card" style={{ width: 'min(640px, 94vw)', maxHeight: '82vh', display: 'flex', flexDirection: 'column', gap: 10 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                            <strong style={{ flex: 1 }}>
                                {pendingCreate ? t('Choose where to save the project') : t('Choose a project folder')}
                            </strong>
                            <button className="hg-icon-btn" type="button" onClick={closePicker} aria-label={t('Cancel')} title={t('Cancel')}>
                                <X size={14} strokeWidth={1.6} aria-hidden="true" />
                            </button>
                        </div>
                        <code style={{ fontSize: 12, opacity: 0.8, wordBreak: 'break-all' }}>{picker.path}</code>
                        {pendingCreate && (
                            <span className="hg-import-hint">
                                {t('A "{0}" folder is created here.', pendingCreate.name)}
                            </span>
                        )}
                        <div style={{ display: 'flex', gap: 8 }}>
                            {picker.parent && (
                                <button className="web-button" type="button" disabled={pickerBusy} onClick={() => void loadBrowse(picker.parent ?? undefined)}>
                                    {t('Up one level')}
                                </button>
                            )}
                            {pendingCreate ? (
                                <button className="web-button primary" type="button" disabled={pickerBusy} onClick={() => void createInPickedFolder(picker.path)}>
                                    {t('Create here')}
                                </button>
                            ) : (
                                <button className="web-button" type="button" disabled={pickerBusy} onClick={() => usePickedFolder(picker.path)}>
                                    {t('Select this folder')}
                                </button>
                            )}
                        </div>
                        {pickerError && <span className="web-field-error">{pickerError}</span>}
                        {(picker.roots ?? []).length > 1 && (
                            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                                {(picker.roots ?? []).map(root => (
                                    <button
                                        key={root.path}
                                        className="web-button"
                                        type="button"
                                        disabled={pickerBusy}
                                        onClick={() => void loadBrowse(root.path)}
                                    >
                                        {root.name}
                                    </button>
                                ))}
                            </div>
                        )}
                        <ul style={{ overflow: 'auto', margin: 0, padding: 0, listStyle: 'none', display: 'flex', flexDirection: 'column', gap: 2 }}>
                            {picker.entries.map(entry => (
                                <li key={entry.path}>
                                    <button
                                        className="hg-recent-open"
                                        type="button"
                                        disabled={pickerBusy}
                                        onClick={() => void loadBrowse(entry.path)}
                                        style={{ width: '100%', display: 'flex', alignItems: 'center', gap: 8 }}
                                    >
                                        <Folder size={14} strokeWidth={1.5} aria-hidden="true" />
                                        <span style={{ flex: 1, textAlign: 'left' }}>{entry.name}</span>
                                        {entry.isProject && <span className="hg-banner-desc">{t('contains project.json')}</span>}
                                    </button>
                                </li>
                            ))}
                            {picker.entries.length === 0 && <li className="hg-banner-desc">{t('No subfolders')}</li>}
                        </ul>
                    </div>
                </div>
            )}
        </div>
    );
}
