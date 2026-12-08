/**
 * 从 GitHub 仓库导入工程
 *
 * 交互分三步：
 * 1. 输入地址 → 解析 ref → 取 tree → 列出候选工程
 * 2. 选定工程后显示体积，超过阈值要求确认
 * 3. 下载并显示进度，可随时取消
 *
 * 任何一步失败都不落库；落库阶段的失败由调用方回滚本次新工程 ID 下的写入。
 */
import React, { useEffect, useRef, useState } from 'react';
import { X, Loader2 } from 'lucide-react';
import { t } from '../../webview/i18n';
import {
    ABSOLUTE_MAX_BYTES,
    CancelToken,
    DownloadProgress,
    FetchLike,
    GitHubImportError,
    GitHubLocation,
    LARGE_PROJECT_BYTES,
    ProjectCandidate,
    RateLimitState,
    ResolvedSource,
    assertStorageCapacity,
    contentVersion,
    discoverProjects,
    downloadProjectWithFallback,
    githubSourceKey,
    jsDelivrFileUrl,
    parseGitHubUrl,
    rawFileUrl,
    resolveSource,
} from '../host/githubImport';
import {
    StoredProject,
    pickProjectDirectory,
    projectFolderAvailable,
    projectFolderName,
} from '../host/projectStore';
import { describeFolderError } from './folderErrors';
import { GITHUB_TEMPLATES } from '../host/exampleProjects';
import {
    ImportLink,
    ManualArchiveLink,
    ZipUrlLink,
    classifyImportLink,
    downloadZip,
    giteeArchiveUrl,
    isZipBytes,
    resolveGiteeDefaultBranch,
} from '../host/linkImport';
import { ImportedZip, importProjectZip } from '../host/projectZip';

/**
 * 原生 fetch 必须以 window 为 this 调用；它会被放进 options 对象、以 options.fetchImpl(...)
 * 的形式调用，不绑定就抛 Illegal invocation
 */
const boundFetch = ((input: string, init?: RequestInit) => fetch(input, init)) as never;

/** 候选工程的 project.json 正文读取：只在列工程名时用，失败不致命 */
function makeReadText(
    fetchImpl: FetchLike,
    owner: string,
    repo: string,
    version: string,
    channel: 'jsdelivr' | 'raw'
) {
    return async (entry: { path: string }): Promise<string | undefined> => {
        // 与正文下载走同一个通道，避免列出工程名时又去碰 raw
        const url = channel === 'jsdelivr'
            ? jsDelivrFileUrl(owner, repo, version, entry.path)
            : rawFileUrl(owner, repo, version, entry.path);
        const response = await fetchImpl(url, {});
        return response.ok ? response.text() : undefined;
    };
}

/**
 * 触发一次导航式下载。
 *
 * 这里不能用 fetch：Gitee 的归档地址在第二跳（`blazearchive`）不回 `ACAO`，
 * 浏览器在跳转处就会被 CORS 挡住。而导航式下载不把字节交给页面脚本，
 * 完全不受这条规则约束，还顺带带上用户自己的登录态。
 */
function openArchiveDownload(url: string): void {
    const anchor = document.createElement('a');
    anchor.href = url;
    // 只加 noopener，**不加 noreferrer**：带上来源站点，Gitee 的反爬才不那么容易
    // 把这次归档下载判成爬虫（实测裸开归档地址会掉进「机器验证」页）
    anchor.rel = 'noopener';
    anchor.target = '_blank';
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
}

/** GitHubImportDialog 只负责取数据；落库由调用方通过 onImport 完成 */
export interface GitHubImportResult {
    /** GitHub 通道才有：候选工程与解析结果。ZIP 通道不解仓库，为空 */
    candidate?: ProjectCandidate;
    source?: ResolvedSource;
    files: Map<string, Uint8Array>;
    name: string;
    sourceUrl: string;
    /** 识别重复导入用的来源标识，见 githubSourceKey */
    sourceKey: string;
    /** 本次下载的 commit SHA */
    sourceRevision: string;
    /** 用户选择「重新下载并覆盖」时要被替换的已有副本；为空表示新建 */
    replace?: StoredProject;
}

interface GitHubImportDialogProps {
    onCancel(): void;
    /** 保存到浏览器存储（新建或覆盖已有副本） */
    onImport(result: GitHubImportResult): Promise<void>;
    /**
     * 保存到用户下载前选好的保存位置（parent 下以工程名新建子目录）。
     * 不提供（浏览器不支持目录读写）时只能下载到浏览器，不出现选位置的按钮。
     */
    onImportToFolder?(result: GitHubImportResult, parent: FileSystemDirectoryHandle): Promise<void>;
    /** 查找同一来源已导入的浏览器副本 */
    findExisting(sourceKey: string): Promise<StoredProject | undefined>;
    /** 直接打开已有副本，不下载 */
    onOpenExisting(project: StoredProject): void;
    /** 预填的仓库地址；给出时打开弹框就开始读取（首页示例卡片用） */
    initialUrl?: string;
}

type Step =
    | { kind: 'url'; error?: string }
    | { kind: 'loading'; label: string }
    /**
     * 浏览器读不到字节，改由用户手动下载 ZIP 再交回来。
     * 这一步没有网络请求，只有「下载」和「拖入/选择文件」两个动作。
     */
    | { kind: 'manual'; link: ManualArchiveLink; downloadUrl?: string; error?: string }
    | { kind: 'choose'; source: ResolvedSource; candidates: ProjectCandidate[]; error?: string }
    | { kind: 'existing'; source: ResolvedSource; candidate: ProjectCandidate; existing: StoredProject }
    | { kind: 'confirm'; source: ResolvedSource; candidate: ProjectCandidate; replace?: StoredProject; error?: string }
    | { kind: 'downloading'; source: ResolvedSource; candidate: ProjectCandidate; progress: DownloadProgress };

function formatBytes(bytes: number): string {
    if (bytes >= 1024 * 1024) {
        return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
    }
    if (bytes >= 1024) {
        return `${Math.round(bytes / 1024)} KB`;
    }
    return `${bytes} B`;
}

/** 把错误翻译成可读文案；限流给出具体恢复时间 */
function describeError(error: unknown): string {
    // 写本地文件夹被打断：浏览器原文对用户没有意义，换成可执行的建议
    const folderMessage = describeFolderError(error);
    if (folderMessage) {
        return folderMessage;
    }
    if (!(error instanceof GitHubImportError)) {
        return error instanceof Error ? error.message : String(error);
    }
    switch (error.code) {
        case 'invalid-url':
            return t('Enter a GitHub repository URL, for example https://github.com/owner/repo');
        case 'unsupported-host': {
            // detail 是主机名，能指出「这个站点我们不认识」，而不是笼统说地址格式不对
            const host = error.options.detail;
            return host
                ? t('{0} cannot be opened in the browser. Use a GitHub or Gitee repository, or a direct ZIP link.', host)
                : t('This address cannot be opened in the browser. Use a GitHub or Gitee repository, or a direct ZIP link.');
        }
        case 'zip-blocked':
            return t('This address does not allow the page to read it (no cross-origin permission). Download the ZIP there and add it here instead.');
        case 'not-zip':
            return t('The address did not return a ZIP file. It may be an error page, or it may require signing in.');
        case 'repo-not-found':
            return t('Repository not found, or it is not publicly accessible.');
        case 'ref-not-found':
            return t('The branch, tag or commit in the URL could not be found.');
        case 'rate-limited': {
            if (error.options.limitKind === 'secondary' && error.options.retryAfterMs) {
                const seconds = Math.ceil(error.options.retryAfterMs / 1000);
                return t('GitHub is rate limiting requests. Try again in about {0} seconds.', seconds);
            }
            if (error.options.resetAt) {
                const time = new Date(error.options.resetAt).toLocaleTimeString();
                return t('GitHub API request limit reached. It resets at {0}.', time);
            }
            return t('GitHub API request limit reached. Please try again later.');
        }
        case 'channel-unavailable': {
            // 快速通道拒绝了（仓库超过 jsDelivr 的 50 MB 上限），而 API 通道配额已用完
            if (error.options.resetAt) {
                const time = new Date(error.options.resetAt).toLocaleTimeString();
                return t('This repository is too large for the fast download channel, and the GitHub API request limit is used up. Try again after {0}.', time);
            }
            return t('This repository is too large for the fast download channel, and the GitHub API request limit is used up. Please try again later.');
        }
        case 'access-denied':
            return t('GitHub denied the request.');
        case 'truncated':
            return t('This repository is too large to list completely, so it cannot be imported safely.');
        case 'submodule':
            return t('This project uses git submodules, which the web version cannot import.');
        case 'symlink':
            return t('This project contains symbolic links, which the web version cannot import.');
        case 'lfs-pointer':
            return t('This project stores files in Git LFS, which the web version cannot import.');
        case 'too-large': {
            // detail 可能是字节数，也可能是 jsdelivr 之类的通道标记
            const numeric = error.options.detail && /^\d+$/.test(error.options.detail)
                ? Number(error.options.detail)
                : undefined;
            const actual = numeric !== undefined ? formatBytes(numeric) : undefined;
            return actual
                ? t('This project is {0}, above the {1} limit for importing in the browser. Open it in VS Code instead.', actual, formatBytes(ABSOLUTE_MAX_BYTES))
                : t('This project is above the {0} limit for importing in the browser. Open it in VS Code instead.', formatBytes(ABSOLUTE_MAX_BYTES));
        }
        case 'quota':
            return t('The browser does not have enough storage left for this project.');
        case 'cancelled':
            return t('Import cancelled.');
        case 'no-project':
            return t('No project.json was found at this address.');
        case 'invalid-project':
            return t('The project is incomplete: project.json could not be read, or it has no HML file.');
        default:
            return error.message;
    }
}

/** 来源地址：指向本次实际下载的 commit，方便用户核对下的是哪个仓库、哪个版本 */
function SourceLink({ source, candidate }: { source: ResolvedSource; candidate: ProjectCandidate }) {
    const repoPath = `${source.owner}/${source.repo}`;
    const version = contentVersion(source);
    const href = `https://github.com/${repoPath}/tree/${version}${candidate.rootPath ? `/${candidate.rootPath}` : ''}`;
    const label = `github.com/${repoPath}${candidate.rootPath ? `/${candidate.rootPath}` : ''}`;
    // 没解析出 commit 时只显示分支名，不能编一个短 SHA
    const revision = source.sha
        ? `${source.ref ? `${source.ref} · ` : ''}${source.sha.slice(0, 7)}`
        : source.ref || t('Latest version');
    return (
        <p className="hg-import-source">
            <a href={href} target="_blank" rel="noreferrer noopener" title={href}>{label}</a>
            <span className="hg-import-source-rev">{revision}</span>
        </p>
    );
}

export function GitHubImportDialog({ onCancel, onImport, onImportToFolder, findExisting, onOpenExisting, initialUrl }: GitHubImportDialogProps) {
    const [url, setUrl] = useState(initialUrl ?? '');
    const [step, setStep] = useState<Step>({ kind: 'url' });
    const [saving, setSaving] = useState(false);
    const cancelTokenRef = useRef<CancelToken | undefined>(undefined);
    const rateLimitRef = useRef(new RateLimitState());
    /** 手动下载通道的文件选择器，拖放不可用时用它兜底 */
    const zipFileRef = useRef<HTMLInputElement>(null);

    // 关掉弹框时中止所有在途请求
    useEffect(() => () => cancelTokenRef.current?.cancel(), []);

    // 预填地址时直接开始读取，省去再点一次「继续」
    useEffect(() => {
        if (initialUrl) {
            void resolveAndImport(initialUrl);
        }
    }, []);

    // 下拉框的值由地址推出来：地址等于某个模板就选中它，手动改过就回到「自定义地址」
    const selectedTemplate = GITHUB_TEMPLATES.find(template => template.url === url.trim())?.id ?? '';

    /** 体积检查：超绝对上限只给提示，超确认阈值要用户确认，其余直接下载 */
    const downloadOrConfirm = async (source: ResolvedSource, candidate: ProjectCandidate, replace?: StoredProject) => {
        if (candidate.estimatedBytes > ABSOLUTE_MAX_BYTES) {
            setStep({
                kind: 'confirm',
                source,
                candidate,
                replace,
                error: describeError(new GitHubImportError('too-large', '', { detail: String(candidate.estimatedBytes) })),
            });
            return;
        }
        // 新导入且能用本地文件夹时总要停在确认页，让用户先选保存位置
        if (candidate.estimatedBytes > LARGE_PROJECT_BYTES || (onImportToFolder && !replace)) {
            setStep({ kind: 'confirm', source, candidate, replace });
            return;
        }
        await startDownload(source, candidate, replace);
    };

    /**
     * 先选保存位置再下载：目录选择器要求用户手势，下载完再弹会被浏览器拦下；
     * 也能在下载前就发现同名文件夹，不白下一趟
     */
    const chooseFolderAndDownload = async (source: ResolvedSource, candidate: ProjectCandidate) => {
        try {
            const parent = await pickProjectDirectory();
            if (!parent) {
                return;
            }
            const folderName = projectFolderName(candidate.name);
            if (!(await projectFolderAvailable(parent, folderName))) {
                setStep({
                    kind: 'confirm',
                    source,
                    candidate,
                    error: t('A folder named "{0}" already exists in "{1}". Choose another location or rename the project.', folderName, parent.name),
                });
                return;
            }
            // 下载前就把子目录建出来：句柄失效、没有写权限这类问题在这里暴露，
            // 只要重选一次位置即可，不会白下一整份工程。空目录会被下次创建沿用。
            await parent.getDirectoryHandle(folderName, { create: true });
            await startDownload(source, candidate, undefined, parent);
        } catch (error) {
            setStep({ kind: 'confirm', source, candidate, error: describeError(error) });
        }
    };

    /** 选定工程后先查是否已导入过：有副本就让用户决定打开还是覆盖，不生成第二份 */
    const selectCandidate = async (source: ResolvedSource, candidate: ProjectCandidate) => {
        const existing = await findExisting(githubSourceKey(source.owner, source.repo, candidate.rootPath))
            .catch(() => undefined);
        if (existing) {
            setStep({ kind: 'existing', source, candidate, existing });
            return;
        }
        await downloadOrConfirm(source, candidate);
    };

    /** parent 给出时下载完写进该保存位置，否则存进浏览器 */
    const startDownload = async (
        source: ResolvedSource,
        candidate: ProjectCandidate,
        replace?: StoredProject,
        parent?: FileSystemDirectoryHandle
    ) => {
        const token = new CancelToken();
        cancelTokenRef.current = token;
        const fetchImpl = boundFetch;

        setStep({
            kind: 'downloading',
            source,
            candidate,
            progress: { filesDone: 0, filesTotal: candidate.fileCount, bytesDone: 0, bytesEstimated: candidate.estimatedBytes },
        });

        try {
            // 存进浏览器时下载前查一次剩余配额；estimate 只是估计值，落库失败仍由调用方回滚
            if (!parent) {
                await assertStorageCapacity(candidate.estimatedBytes, () => navigator.storage.estimate());
            }

            // 快速通道的清单可能滞后于仓库最新提交，校验失败时这里会自动换 API 通道重下一次
            const { project, source: usedSource } = await downloadProjectWithFallback(source, candidate, {
                fetchImpl,
                rateLimit: rateLimitRef.current,
                signal: token.signal,
                token,
                onProgress: progress => setStep(current =>
                    current.kind === 'downloading' ? { ...current, progress } : current
                ),
            });

            const result: GitHubImportResult = {
                candidate,
                source: usedSource,
                files: project.files,
                name: project.name,
                sourceUrl: url.trim(),
                sourceKey: githubSourceKey(usedSource.owner, usedSource.repo, candidate.rootPath),
                sourceRevision: contentVersion(usedSource),
                replace,
            };
            // 落库由父组件做，写浏览器失败时它负责回滚
            setSaving(true);
            if (parent) {
                await onImportToFolder!(result, parent);
            } else {
                await onImport(result);
            }
        } catch (error) {
            if (token.isCancelled) {
                setStep({ kind: 'url', error: describeError(error) });
            } else if (error instanceof GitHubImportError && !isRecoverable(error)) {
                setStep({ kind: 'url', error: describeError(error) });
            } else {
                setStep({ kind: 'confirm', source, candidate, replace, error: describeError(error) });
            }
        } finally {
            setSaving(false);
            cancelTokenRef.current = undefined;
        }
    };

    const beginImport = (event: React.FormEvent) => {
        event.preventDefault();
        if (step.kind === 'loading') {
            return;
        }
        void resolveAndImport(url);
    };

    /**
     * ZIP 通道：解压后直接打开，不再停下来问保存位置。
     *
     * zip 已经在用户磁盘上了，再让用户挑一次文件夹、逐个写 198 个文件是绕远路——
     * 写真实目录要经过 Chrome 的临时文件改名和安全软件逐个扫描，明显比写浏览器存储慢。
     * 需要让 AI 工具读写时，可以在启动页用「移到本地文件夹」再落盘。
     */
    const openZip = async (
        fileName: string,
        data: Uint8Array,
        source: { sourceUrl: string; sourceKey: string }
    ) => {
        let imported: ImportedZip;
        try {
            imported = importProjectZip(fileName, data);
        } catch (error) {
            // 压缩包损坏与「里面没有工程」要给不同的提示
            const message = error instanceof Error ? error.message : '';
            throw message.includes('project.json')
                ? new GitHubImportError('invalid-project', 'ZIP has no project.json', { cause: error })
                : new GitHubImportError('not-zip', 'ZIP could not be opened', { cause: error });
        }
        setStep({ kind: 'loading', label: t('Opening project…') });
        setSaving(true);
        try {
            await onImport({
                files: imported.files,
                name: imported.name,
                sourceUrl: source.sourceUrl,
                sourceKey: source.sourceKey,
                sourceRevision: '',
            });
        } finally {
            setSaving(false);
        }
    };

    /** ZIP 直链：对方开放了跨域才能读，读不到时错误会落到 zip-blocked，不会误报网络故障 */
    const importZipLink = async (link: ZipUrlLink) => {
        const token = new CancelToken();
        cancelTokenRef.current = token;
        setStep({ kind: 'loading', label: t('Downloading ZIP…') });
        try {
            const data = await downloadZip(link.url, {
                fetchImpl: boundFetch,
                signal: token.signal,
                maxBytes: ABSOLUTE_MAX_BYTES,
            });
            await openZip(link.fileName, data, { sourceUrl: link.url, sourceKey: link.sourceKey });
        } catch (error) {
            setStep({ kind: 'url', error: describeError(error) });
        } finally {
            cancelTokenRef.current = undefined;
        }
    };

    /**
     * 浏览器读不到该仓库的字节，改为引导用户自己下载 ZIP。
     *
     * 下载是浏览器的导航行为，不受 CORS 约束，还带着用户自己的登录态，
     * 因此私有仓库同样可用——这也是这里不引入访问令牌方案的原因。
     */
    const planManualDownload = async (link: ManualArchiveLink) => {
        if (link.downloadUrl) {
            // 仍在提交按钮的手势里，此时打开不会被弹窗拦截
            openArchiveDownload(link.downloadUrl);
            setStep({ kind: 'manual', link, downloadUrl: link.downloadUrl });
            return;
        }
        // Gitee 的归档地址必须带 ref，缺省会 404，所以先问一次默认分支。
        // 这次请求在 await 之后，手势已失效，只显示按钮而不自动下载
        setStep({ kind: 'loading', label: t('Reading repository…') });
        const branch = await resolveGiteeDefaultBranch(link.owner, link.repo, { fetchImpl: boundFetch });
        const downloadUrl = branch ? giteeArchiveUrl(link.owner, link.repo, branch) : undefined;
        setStep({ kind: 'manual', link, downloadUrl });
    };

    /** 用户拖入或选中的 ZIP：与直链走同一个解压入口，成功后直接打开 */
    const importZipFile = async (manual: Extract<Step, { kind: 'manual' }>, file: File) => {
        const { link } = manual;
        try {
            const data = new Uint8Array(await file.arrayBuffer());
            if (!isZipBytes(data)) {
                throw new GitHubImportError('not-zip', 'Not a ZIP file');
            }
            if (data.byteLength > ABSOLUTE_MAX_BYTES) {
                throw new GitHubImportError('too-large', 'ZIP exceeds the import size limit', {
                    detail: String(data.byteLength),
                });
            }
            await openZip(file.name, data, { sourceUrl: link.input, sourceKey: link.sourceKey });
        } catch (error) {
            // openZip 已经切到「正在打开」，失败时回到拖入页，让用户换个文件再试
            setStep({ ...manual, error: describeError(error) });
        }
    };

    /** 地址分类决定走哪条通道：GitHub / 镜像 → 解析仓库；Gitee → 手动下载；ZIP 直链 → 取字节 */
    const resolveAndImport = async (targetUrl: string) => {
        rateLimitRef.current = new RateLimitState();
        let link: ImportLink;
        try {
            link = classifyImportLink(targetUrl);
        } catch (error) {
            setStep({ kind: 'url', error: describeError(error) });
            return;
        }

        if (link.kind === 'unsupported') {
            setStep({
                kind: 'url',
                error: describeError(new GitHubImportError('unsupported-host', 'Unsupported host', { detail: link.host })),
            });
            return;
        }
        if (link.kind === 'zip') {
            await importZipLink(link);
            return;
        }
        if (link.kind === 'archive') {
            await planManualDownload(link);
            return;
        }
        // github 与镜像改写走同一条快速通道
        await resolveGitHub(link.url);
    };

    const resolveGitHub = async (targetUrl: string) => {
        let location: GitHubLocation;
        try {
            location = parseGitHubUrl(targetUrl);
        } catch (error) {
            setStep({ kind: 'url', error: describeError(error) });
            return;
        }

        setStep({ kind: 'loading', label: t('Reading repository…') });
        const fetchImpl = boundFetch;
        const options = { fetchImpl, rateLimit: rateLimitRef.current };

        try {
            // 优先走 jsDelivr（不吃 GitHub 配额），失败自动降级到 API
            const resolvedSource = await resolveSource(location.owner, location.repo, location.pathSegments, options);

            // 文件链接（/blob/）按文件所在目录限定范围；/tree/ 按剩余路径限定
            const scopeSegments = location.isBlob
                ? resolvedSource.scopePath.split('/').filter(Boolean).slice(0, -1)
                : resolvedSource.scopePath.split('/').filter(Boolean);
            const scopePath = scopeSegments.join('/');

            const candidates = await discoverProjects(
                location.owner,
                location.repo,
                resolvedSource.sha,
                resolvedSource.tree,
                scopePath,
                {
                    ...options,
                    readText: makeReadText(
                        fetchImpl,
                        location.owner,
                        location.repo,
                        contentVersion(resolvedSource),
                        resolvedSource.contentChannel
                    ),
                }
            );

            if (candidates.length === 0) {
                setStep({ kind: 'url', error: t('No project.json was found at this address.') });
                return;
            }

            const source: ResolvedSource = { ...resolvedSource, scopePath, candidates };

            if (candidates.length === 1) {
                await selectCandidate(source, candidates[0]);
                return;
            }

            setStep({ kind: 'choose', source, candidates });
        } catch (error) {
            setStep({ kind: 'url', error: describeError(error) });
        }
    };

    const header = (
        <div className="hg-modal-head">
            <h2>{t('Open from a Link')}</h2>
            <button className="hg-icon-btn" type="button" onClick={onCancel} aria-label={t('Cancel')} title={t('Cancel')}>
                <X size={14} strokeWidth={1.6} aria-hidden="true" />
            </button>
        </div>
    );

    if (step.kind === 'loading') {
        return (
            <div className="web-card web-form web-modal" role="dialog" aria-label={t('Open from a Link')}>
                {header}
                <div className="hg-import-status">
                    <Loader2 size={15} className="hg-spin" aria-hidden="true" />
                    <span>{step.label}</span>
                </div>
            </div>
        );
    }

    // 浏览器读不到字节：引导用户自己下载 ZIP 再交回来
    if (step.kind === 'manual') {
        const { link, downloadUrl } = step;
        return (
            <div className="web-card web-form web-modal" role="dialog" aria-label={t('Open from a Link')}>
                {header}
                <p className="hg-import-hint">
                    {t('The browser cannot read files from {0}. Download the ZIP there, then add it here. Private repositories work too, because the download uses your own sign-in.', `gitee.com/${link.owner}/${link.repo}`)}
                </p>
                <div className="web-modal-actions">
                    {downloadUrl
                        ? (
                            <button className="web-button primary" type="button" onClick={() => openArchiveDownload(downloadUrl)}>
                                {t('Download ZIP')}
                            </button>
                        )
                        : null}
                    {/* 常驻兜底：直接下载被 Gitee 拦下（机器验证）时，从仓库页点下载一定能过 */}
                    <a
                        className={downloadUrl ? 'web-button' : 'web-button primary'}
                        href={link.repoUrl}
                        target="_blank"
                        rel="noopener"
                    >
                        {t('Open the Repository Page')}
                    </a>
                </div>
                <p className="hg-import-hint">
                    {t('If Gitee shows a verification page, finish it and the ZIP downloads. You can also open the repository page and use its own download button. When the download finishes, add the ZIP here and the project opens right away.')}
                </p>
                <div
                    className="hg-import-dropzone"
                    onDragOver={event => event.preventDefault()}
                    onDrop={event => {
                        event.preventDefault();
                        const file = event.dataTransfer.files[0];
                        if (file) {
                            void importZipFile(step, file);
                        }
                    }}
                >
                    <span className="hg-import-dropzone-text">{t('Drop the downloaded ZIP here')}</span>
                    <button className="web-button" type="button" onClick={() => zipFileRef.current?.click()}>
                        {t('Choose a File')}
                    </button>
                </div>
                <input
                    ref={zipFileRef}
                    className="hg-import-file"
                    type="file"
                    accept=".zip"
                    onChange={event => {
                        const file = event.currentTarget.files?.[0];
                        // 清空 value，连续选同一个文件也能再次触发 change
                        event.currentTarget.value = '';
                        if (file) {
                            void importZipFile(step, file);
                        }
                    }}
                />
                {step.error && <p className="web-field-error">{step.error}</p>}
                <div className="web-modal-actions">
                    <button className="web-button" type="button" onClick={() => setStep({ kind: 'url' })}>{t('Back')}</button>
                </div>
            </div>
        );
    }

    if (step.kind === 'choose') {
        return (
            <div className="web-card web-form web-modal" role="dialog" aria-label={t('Open from a Link')}>
                {header}
                <p className="hg-import-hint">{t('This repository contains more than one project. Choose one to import.')}</p>
                <ul className="hg-import-list">
                    {step.candidates.map(candidate => (
                        <li key={candidate.rootPath}>
                            <button
                                className="hg-import-option"
                                type="button"
                                onClick={() => void selectCandidate(step.source, candidate)}
                            >
                                <span className="hg-import-option-name">{candidate.name}</span>
                                <span className="hg-import-option-meta">
                                    {candidate.rootPath || t('Repository root')}
                                    {' · '}
                                    {t('{0} files', candidate.fileCount)}
                                    {' · '}
                                    {formatBytes(candidate.estimatedBytes)}
                                </span>
                            </button>
                        </li>
                    ))}
                </ul>
                {step.error && <p className="web-field-error">{step.error}</p>}
                <div className="web-modal-actions">
                    <button className="web-button" type="button" onClick={() => setStep({ kind: 'url' })}>{t('Back')}</button>
                </div>
            </div>
        );
    }

    if (step.kind === 'existing') {
        const { existing, source, candidate } = step;
        // 副本记录的是下载时的 commit；与这次解析出的 SHA 相同说明仓库没有更新。
        // 解析不出 commit 时只能按分支名比较，此时「相同」只说明分支名没变
        const upToDate = Boolean(source.sha) && existing.sourceRevision === source.sha;
        return (
            <div className="web-card web-form web-modal" role="dialog" aria-label={t('Open from a Link')}>
                {header}
                <SourceLink source={source} candidate={candidate} />
                <p className="hg-import-hint">
                    {t('This project is already in this browser as "{0}" (last saved {1}).', existing.name, new Date(existing.updatedAt).toLocaleString())}
                </p>
                <p className="hg-import-hint">
                    {upToDate
                        ? t('It was downloaded from the current version of the repository.')
                        : t('The repository has changed since it was downloaded.')}
                    {' '}
                    {t('Downloading again replaces the existing copy, including any changes made in the browser.')}
                </p>
                <div className="web-modal-actions">
                    <button className="web-button primary" type="button" onClick={() => onOpenExisting(existing)}>
                        {t('Open Existing Copy')}
                    </button>
                    <button
                        className="web-button"
                        type="button"
                        onClick={() => void downloadOrConfirm(source, candidate, existing)}
                    >
                        {t('Download Again and Replace')}
                    </button>
                    {/* 已有的浏览器副本 AI 读不到：允许另存一份到本地文件夹，不动浏览器副本 */}
                    {onImportToFolder && (
                        <button
                            className="web-button"
                            type="button"
                            onClick={() => setStep({ kind: 'confirm', source, candidate })}
                        >
                            {t('Download to a Local Folder')}
                        </button>
                    )}
                    <button className="web-button" type="button" onClick={() => setStep({ kind: 'url' })}>{t('Back')}</button>
                </div>
            </div>
        );
    }

    if (step.kind === 'confirm') {
        const tooLarge = step.candidate.estimatedBytes > ABSOLUTE_MAX_BYTES;
        // 覆盖已有副本只能写回浏览器，不给选位置
        const canChooseFolder = Boolean(onImportToFolder) && !step.replace;
        return (
            <div className="web-card web-form web-modal" role="dialog" aria-label={t('Open from a Link')}>
                {header}
                <SourceLink source={step.source} candidate={step.candidate} />
                <p className="hg-import-hint">
                    {t('{0} has {1} files and is about {2}.', step.candidate.name, step.candidate.fileCount, formatBytes(step.candidate.estimatedBytes))}
                </p>
                <p className="hg-import-hint">
                    {step.replace
                        ? t('It replaces the existing copy "{0}" in this browser.', step.replace.name)
                        : canChooseFolder
                            ? t('Choose a save location and a "{0}" folder is created there, so AI tools can read and edit the project files directly. Files kept in the browser cannot be reached by AI tools or other programs.', projectFolderName(step.candidate.name))
                            : t('It is downloaded into this browser. HoneyGUI simulation runs here; flashing to a board needs the VS Code extension.')}
                </p>
                {step.error && <p className="web-field-error">{step.error}</p>}
                <div className="web-modal-actions">
                    {canChooseFolder && (
                        <button
                            className="web-button primary"
                            type="button"
                            disabled={tooLarge}
                            onClick={() => void chooseFolderAndDownload(step.source, step.candidate)}
                        >
                            {t('Choose Location and Download')}
                        </button>
                    )}
                    <button
                        className={canChooseFolder ? 'web-button' : 'web-button primary'}
                        type="button"
                        disabled={tooLarge}
                        onClick={() => void startDownload(step.source, step.candidate, step.replace)}
                    >
                        {step.replace ? t('Replace') : canChooseFolder ? t('Download to Browser') : t('Import')}
                    </button>
                    <button className="web-button" type="button" onClick={() => setStep({ kind: 'url' })}>{t('Back')}</button>
                </div>
            </div>
        );
    }

    if (step.kind === 'downloading') {
        const { progress } = step;
        const percent = progress.filesTotal > 0
            ? Math.round((progress.filesDone / progress.filesTotal) * 100)
            : 0;
        return (
            <div className="web-card web-form web-modal" role="dialog" aria-label={t('Open from a Link')}>
                {header}
                <SourceLink source={step.source} candidate={step.candidate} />
                <div className="hg-import-progress">
                    <div className="hg-import-progress-track">
                        <div className="hg-import-progress-bar" style={{ width: `${percent}%` }} />
                    </div>
                    <div className="hg-import-progress-text">
                        <span>{t('{0} of {1} files', progress.filesDone, progress.filesTotal)}</span>
                        <span>{formatBytes(progress.bytesDone)}</span>
                    </div>
                </div>
                <div className="web-modal-actions">
                    <button
                        className="web-button"
                        type="button"
                        disabled={saving}
                        onClick={() => cancelTokenRef.current?.cancel()}
                    >
                        {t('Cancel')}
                    </button>
                </div>
            </div>
        );
    }

    // 输入地址
    return (
        <form className="web-card web-form web-modal" onSubmit={beginImport} role="dialog" aria-label={t('Open from a Link')}>
            {header}
            <label className="web-field">
                <span className="web-field-label">{t('Template')}</span>
                <select
                    className="web-input"
                    value={selectedTemplate}
                    onChange={e => {
                        const template = GITHUB_TEMPLATES.find(item => item.id === e.target.value);
                        // 选「自定义地址」时清空，让用户直接粘贴
                        setUrl(template?.url ?? '');
                        if (step.kind === 'url' && step.error) {
                            setStep({ kind: 'url' });
                        }
                    }}
                >
                    <option value="">{t('Custom URL')}</option>
                    {GITHUB_TEMPLATES.map(template => (
                        <option key={template.id} value={template.id}>
                            {template.name} — {t(template.descriptionKey)}
                        </option>
                    ))}
                </select>
            </label>
            <label className="web-field">
                <span className="web-field-label">{t('Repository or ZIP URL')}</span>
                <input
                    className="web-input"
                    value={url}
                    onChange={e => setUrl(e.target.value)}
                    placeholder="https://github.com/owner/repo · https://gitee.com/owner/repo · https://…/project.zip"
                    autoFocus
                    spellCheck={false}
                />
            </label>
            <p className="hg-import-hint">
                {onImportToFolder
                    ? t('GitHub and mirrored Gitee repositories are read directly; for other Gitee repositories, download the ZIP and add it here. A direct .zip link also works. GitHub projects can go to a local folder or into this browser.')
                    : t('GitHub and mirrored Gitee repositories are read directly; for other Gitee repositories, download the ZIP and add it here. A direct .zip link also works. Projects are downloaded into this browser and can be exported as a ZIP.')}
            </p>
            {step.kind === 'url' && step.error && <p className="web-field-error">{step.error}</p>}
            <div className="web-modal-actions">
                <button className="web-button primary" type="submit" disabled={!url.trim()}>{t('Continue')}</button>
                <button className="web-button" type="button" onClick={onCancel}>{t('Cancel')}</button>
            </div>
        </form>
    );
}

/** 下载阶段的错误是否值得回到「确认」再试一次（网络类值得，结构性错误不值得） */
function isRecoverable(error: GitHubImportError): boolean {
    return error.code === 'network' || error.code === 'rate-limited';
}
