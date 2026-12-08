/**
 * 导入入口的地址分类（浏览器版）
 *
 * 用户粘进来的地址有三种可能，各自的通道完全不同：
 *
 *   1. GitHub 仓库地址
 *      → 走 githubImport.ts 的 jsDelivr 快速通道（不吃配额、6 路并发）
 *
 *   2. Gitee 仓库地址
 *      → 浏览器读不到内容：`raw.giteeusercontent.com`、`/repository/archive/*.zip`
 *        的最终响应都不回 `Access-Control-Allow-Origin`（Gitee 的白名单只放行自家页面），
 *        而唯一回 `ACAO: *` 的 `api/v5` 是「一次一个文件、匿名 60 次/小时」的形状，
 *        装不下几百个文件的工程。
 *        因此这里不尝试读取，改为引导用户「自己点下载 ZIP，再把文件交回来」——
 *        下载是浏览器的导航行为，不受 CORS 约束，还顺带带上了用户的 Gitee 登录态，
 *        私有仓库同样适用。
 *
 *        即使某些仓库在 GitHub 上有镜像，也**不做自动改写**：一条规则对到底，
 *        用户不会遇到「同样是 Gitee 地址，有的自动打开、有的要下载」的分裂行为，
 *        也不会在镜像悄悄漂移时拿到旧内容。
 *
 *   3. 任意 ZIP 直链
 *      → 直接取字节解压。能否成功取决于对方服务器是否回 `ACAO`，
 *        失败时按跨域错误提示，不误报成网络故障。
 *
 * 本模块只做「地址 → 通道」的判定和纯下载，不碰 IndexedDB 与 UI，便于单测注入假 fetch。
 */
import {
    FetchLike,
    GitHubImportError,
    ResponseLike,
} from './githubImport';

// ---------------------------------------------------------------------------
// 类型
// ---------------------------------------------------------------------------

export interface GitHubRepoLink {
    kind: 'github';
    url: string;
    input: string;
}

/** 浏览器读不到，只能由用户手动下载 ZIP 的仓库 */
export interface ManualArchiveLink {
    kind: 'archive';
    input: string;
    owner: string;
    repo: string;
    /** 地址里显式给出的 ref（`/tree/`、`/blob/` 之后那段）；没有则需解析默认分支 */
    ref?: string;
    /** 仓库首页：归档地址拼不出来时，用户仍可以自己去点「下载 ZIP」 */
    repoUrl: string;
    /** 已确定的归档下载地址；ref 未知时为空 */
    downloadUrl?: string;
    /** 识别重复导入用的来源标识 */
    sourceKey: string;
}

/** 浏览器可直接读取的 ZIP 直链 */
export interface ZipUrlLink {
    kind: 'zip';
    input: string;
    url: string;
    fileName: string;
    sourceKey: string;
}

export interface UnsupportedLink {
    kind: 'unsupported';
    input: string;
    host: string;
}

export type ImportLink = GitHubRepoLink | ManualArchiveLink | ZipUrlLink | UnsupportedLink;

// ---------------------------------------------------------------------------
// 地址分类
// ---------------------------------------------------------------------------

const GITHUB_HOSTS = new Set(['github.com', 'www.github.com']);
const GITEE_HOSTS = new Set(['gitee.com', 'www.gitee.com']);

export function classifyImportLink(input: string): ImportLink {
    const trimmed = input.trim();
    if (!trimmed) {
        throw new GitHubImportError('invalid-url', 'Empty URL');
    }

    let url: URL;
    try {
        url = new URL(trimmed.includes('://') ? trimmed : `https://${trimmed}`);
    } catch (error) {
        throw new GitHubImportError('invalid-url', 'Not a valid URL', { cause: error });
    }

    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
        throw new GitHubImportError('invalid-url', 'URL must use http or https');
    }

    const host = url.hostname.toLowerCase();
    const segments = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);

    if (GITEE_HOSTS.has(host)) {
        return classifyGitee(segments, trimmed);
    }
    // GitHub 的路径解析（含 /tree/、/blob/、/commit/ 的 ref 切分）交给 parseGitHubUrl，
    // 这里原样透传：`/archive/refs/heads/x.zip` 这类归档直链会被它退化成仓库根，
    // 直接打开仓库比报「读不到」更有用
    if (GITHUB_HOSTS.has(host)) {
        return { kind: 'github', url: trimmed, input: trimmed };
    }
    if (isZipPath(segments)) {
        return makeZipLink(url, trimmed);
    }
    return { kind: 'unsupported', input: trimmed, host };
}

function classifyGitee(segments: string[], input: string): ImportLink {
    if (segments.length < 2 || !segments[0] || !segments[1]) {
        throw new GitHubImportError('invalid-url', 'URL does not point to a repository');
    }

    const owner = segments[0];
    const repo = segments[1].replace(/\.git$/i, '');

    // 已经是归档链接：/o/r/repository/archive/{ref}.zip
    if (segments[2] === 'repository' && segments[3] === 'archive' && segments[4]) {
        return makeArchiveLink(owner, repo, segments[4].replace(/\.zip$/i, ''), input);
    }

    // /tree/{ref}/{path} 与 /blob/{ref}/{path}：只取第一段当 ref，其余是子路径。
    // 分支名本身可以含 `/`，从字面上分不开；GitHub 那边靠「最长候选优先 + 接口确认」解决，
    // 这里不做多花请求的猜测——猜错会生成一个 404 的下载地址，反而更难排查。
    // 含 `/` 的分支名请用 Gitee 页面上的「下载 ZIP」按钮，或用仓库根地址。
    const head = segments[2];
    const ref = head === 'tree' || head === 'blob' ? segments[3] : undefined;
    return makeArchiveLink(owner, repo, ref, input);
}

function makeArchiveLink(owner: string, repo: string, ref: string | undefined, input: string): ManualArchiveLink {
    return {
        kind: 'archive',
        input,
        owner,
        repo,
        ref,
        repoUrl: `https://gitee.com/${owner}/${repo}`,
        // ref 里含 `/` 时无法从路径上区分分支边界，按整段编码；绝大多数分支名不含 `/`
        downloadUrl: ref ? giteeArchiveUrl(owner, repo, ref) : undefined,
        sourceKey: `gitee.com/${owner.toLowerCase()}/${repo.toLowerCase()}`,
    };
}

/** Gitee 的归档下载地址；ref 缺省时 Gitee 返回 404，必须显式给出分支 */
export function giteeArchiveUrl(owner: string, repo: string, ref: string): string {
    return `https://gitee.com/${owner}/${repo}/repository/archive/${encodeURIComponent(ref)}.zip`;
}

/** 仓库不存在或缺 ref 时 Gitee 回 404，所以默认分支必须问接口要 */
export async function resolveGiteeDefaultBranch(
    owner: string,
    repo: string,
    options: { fetchImpl: FetchLike; signal?: AbortSignal }
): Promise<string | undefined> {
    try {
        const response = await options.fetchImpl(
            `https://gitee.com/api/v5/repos/${owner}/${repo}`,
            { signal: options.signal }
        );
        if (!response.ok) {
            return undefined;
        }
        const payload = await response.json() as { default_branch?: unknown };
        return typeof payload?.default_branch === 'string' && payload.default_branch
            ? payload.default_branch
            : undefined;
    } catch {
        // 取不到默认分支不是致命错误：调用方退回让用户在仓库页自己点下载
        return undefined;
    }
}

function makeZipLink(url: URL, input: string): ZipUrlLink {
    const fileName = url.pathname.split('/').filter(Boolean).pop() ?? 'project.zip';
    return {
        kind: 'zip',
        input,
        url: url.toString(),
        fileName,
        sourceKey: `zip:${url.hostname.toLowerCase()}${url.pathname}`,
    };
}

function isZipPath(segments: string[]): boolean {
    const last = segments[segments.length - 1];
    return typeof last === 'string' && /\.zip$/i.test(last);
}

// ---------------------------------------------------------------------------
// ZIP 直链下载
// ---------------------------------------------------------------------------

/** ZIP 本地文件头；空压缩包是 PK\x05\x06 */
export function isZipBytes(bytes: Uint8Array): boolean {
    if (bytes.byteLength < 4) {
        return false;
    }
    if (bytes[0] !== 0x50 || bytes[1] !== 0x4b) {
        return false;
    }
    return (bytes[2] === 0x03 && bytes[3] === 0x04) || (bytes[2] === 0x05 && bytes[3] === 0x06);
}

/**
 * 取 ZIP 直链的字节。
 *
 * 失败要分三类报，不能笼统说「网络错误」：
 * - 服务器没开跨域：`fetch` 直接抛 TypeError，用户看到的原因必须是「这个地址不允许本页面读取」
 * - 返回了网页而不是文件：多半是错误页或需要登录，用魔数识别
 * - 真的网络故障
 */
export async function downloadZip(
    url: string,
    options: { fetchImpl: FetchLike; signal?: AbortSignal; maxBytes: number }
): Promise<Uint8Array> {
    let response: ResponseLike;
    try {
        response = await options.fetchImpl(url, { signal: options.signal });
    } catch (error) {
        if (options.signal?.aborted) {
            throw new GitHubImportError('cancelled', 'Download cancelled');
        }
        throw new GitHubImportError('zip-blocked', `Cannot read ${url}`, { cause: error });
    }

    if (!response.ok) {
        throw new GitHubImportError(
            response.status === 404 ? 'repo-not-found' : 'network',
            `ZIP responded ${response.status}`
        );
    }

    // 有 content-length 就先挡一次，避免把几百 MB 读进内存再拒绝
    const declared = Number(response.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > options.maxBytes) {
        throw new GitHubImportError('too-large', 'ZIP exceeds the import size limit', { detail: String(declared) });
    }

    let bytes: Uint8Array;
    try {
        bytes = new Uint8Array(await response.arrayBuffer());
    } catch (error) {
        throw new GitHubImportError('network', `Failed to read ${url}`, { cause: error });
    }

    if (options.signal?.aborted) {
        throw new GitHubImportError('cancelled', 'Download cancelled');
    }
    if (bytes.byteLength > options.maxBytes) {
        throw new GitHubImportError('too-large', 'ZIP exceeds the import size limit', { detail: String(bytes.byteLength) });
    }
    if (!isZipBytes(bytes)) {
        throw new GitHubImportError('not-zip', 'The address did not return a ZIP file');
    }
    return bytes;
}
