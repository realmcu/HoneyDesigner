/**
 * 导入地址分类与 ZIP 直链下载的单测。
 *
 * 这里只覆盖纯逻辑：分类结果决定走哪条通道，判错会让用户看到错误的失败原因
 * （例如把「对方没开跨域」报成网络故障，用户会一直重试）。
 */
import { FetchLike, GitHubImportError, ResponseLike } from '../../web/host/githubImport';
import {
    classifyImportLink,
    downloadZip,
    giteeArchiveUrl,
    isZipBytes,
    resolveGiteeDefaultBranch,
} from '../../web/host/linkImport';

const MAX = 1024;

function response(options: {
    status?: number;
    body?: string | Uint8Array;
    headers?: Record<string, string>;
}): ResponseLike {
    const status = options.status ?? 200;
    const headers = options.headers ?? {};
    const bytes = typeof options.body === 'string'
        ? new TextEncoder().encode(options.body)
        : options.body ?? new Uint8Array();
    return {
        ok: status >= 200 && status < 300,
        status,
        headers: { get: name => headers[name.toLowerCase()] ?? null },
        text: async () => new TextDecoder().decode(bytes),
        json: async () => JSON.parse(new TextDecoder().decode(bytes)),
        arrayBuffer: async () => bytes.buffer.slice(0) as ArrayBuffer,
        body: null,
    };
}

/** 4 字节 ZIP 头后面补足 content */
function zipBytes(tail = 'x'): Uint8Array {
    return new Uint8Array([0x50, 0x4b, 0x03, 0x04, ...new TextEncoder().encode(tail)]);
}

describe('classifyImportLink', () => {
    it('GitHub 地址原样交给 GitHub 通道', () => {
        const link = classifyImportLink('https://github.com/owner/repo');
        expect(link.kind).toBe('github');
        expect(link.kind === 'github' && link.url).toBe('https://github.com/owner/repo');
    });

    it('Gitee 地址一律走手动下载，即使有 GitHub 镜像也不自动改写', () => {
        const link = classifyImportLink('https://gitee.com/realmcu/honeygui-template-rotary');
        expect(link.kind).toBe('archive');
        if (link.kind !== 'archive') return;
        expect(link.owner).toBe('realmcu');
        expect(link.repo).toBe('honeygui-template-rotary');
        expect(link.sourceKey).toBe('gitee.com/realmcu/honeygui-template-rotary');
    });

    it('有镜像的组织同样保留 /tree/ 之后的 ref，走下载而不是镜像', () => {
        const link = classifyImportLink('https://gitee.com/realmcu/honeygui-template-rotary/tree/master/ui');
        expect(link.kind).toBe('archive');
        if (link.kind !== 'archive') return;
        expect(link.ref).toBe('master');
        expect(link.downloadUrl).toBe(giteeArchiveUrl('realmcu', 'honeygui-template-rotary', 'master'));
    });

    it('其他组织的 Gitee 仓库不猜镜像，改为引导手动下载', () => {
        const link = classifyImportLink('https://gitee.com/someone/led-ui');
        expect(link.kind).toBe('archive');
        if (link.kind !== 'archive') return;
        expect(link.owner).toBe('someone');
        expect(link.repo).toBe('led-ui');
        expect(link.sourceKey).toBe('gitee.com/someone/led-ui');
        expect(link.repoUrl).toBe('https://gitee.com/someone/led-ui');
        // 没有显式 ref 时拼不出归档地址，要先问默认分支
        expect(link.downloadUrl).toBeUndefined();
    });

    it('Gitee 的 /tree/ 地址只取第一段当 ref，其余算子路径', () => {
        const link = classifyImportLink('https://gitee.com/someone/led-ui/tree/feat/ui');
        expect(link.kind).toBe('archive');
        if (link.kind !== 'archive') return;
        expect(link.ref).toBe('feat');
        expect(link.downloadUrl).toBe(giteeArchiveUrl('someone', 'led-ui', 'feat'));
    });

    it('已经是 Gitee 归档链接时直接沿用', () => {
        const link = classifyImportLink('https://gitee.com/someone/led-ui/repository/archive/v1.2.zip');
        expect(link.kind).toBe('archive');
        expect(link.kind === 'archive' && link.downloadUrl).toBe(giteeArchiveUrl('someone', 'led-ui', 'v1.2'));
    });

    it('任意站点的 .zip 直链走 ZIP 通道', () => {
        const link = classifyImportLink('https://cdn.example.com/projects/demo.zip');
        expect(link.kind).toBe('zip');
        if (link.kind !== 'zip') return;
        expect(link.fileName).toBe('demo.zip');
        expect(link.sourceKey).toBe('zip:cdn.example.com/projects/demo.zip');
    });

    it('不认识的站点既不是仓库也不是 ZIP 时明确报「不支持」', () => {
        const link = classifyImportLink('https://gitlab.com/someone/repo');
        expect(link.kind).toBe('unsupported');
        expect(link.kind === 'unsupported' && link.host).toBe('gitlab.com');
    });

    it('空地址与非法地址抛 invalid-url', () => {
        expect(() => classifyImportLink('   ')).toThrow(GitHubImportError);
        expect(() => classifyImportLink('ftp://example.com/x')).toThrow(GitHubImportError);
    });
});

describe('giteeArchiveUrl', () => {
    it('ref 整段编码，避免含 / 的分支名被截断', () => {
        expect(giteeArchiveUrl('o', 'r', 'feat/x')).toBe(
            'https://gitee.com/o/r/repository/archive/feat%2Fx.zip'
        );
    });
});

describe('resolveGiteeDefaultBranch', () => {
    it('取到 default_branch', async () => {
        const fetchImpl: FetchLike = async () => response({ body: JSON.stringify({ default_branch: 'master' }) });
        await expect(resolveGiteeDefaultBranch('o', 'r', { fetchImpl })).resolves.toBe('master');
    });

    it('仓库不存在时返回 undefined，不抛错', async () => {
        const fetchImpl: FetchLike = async () => response({ status: 404, body: '{}' });
        await expect(resolveGiteeDefaultBranch('o', 'r', { fetchImpl })).resolves.toBeUndefined();
    });

    it('网络异常时返回 undefined', async () => {
        const fetchImpl: FetchLike = async () => {
            throw new TypeError('Failed to fetch');
        };
        await expect(resolveGiteeDefaultBranch('o', 'r', { fetchImpl })).resolves.toBeUndefined();
    });
});

describe('isZipBytes', () => {
    it('识别普通 ZIP 与空压缩包', () => {
        expect(isZipBytes(zipBytes())).toBe(true);
        expect(isZipBytes(new Uint8Array([0x50, 0x4b, 0x05, 0x06]))).toBe(true);
    });

    it('拒绝 HTML 错误页', () => {
        expect(isZipBytes(new TextEncoder().encode('<!DOCTYPE html>'))).toBe(false);
        expect(isZipBytes(new Uint8Array([0x50, 0x4b]))).toBe(false);
    });
});

describe('downloadZip', () => {
    it('成功时返回字节', async () => {
        const fetchImpl: FetchLike = async () => response({ body: zipBytes() });
        const bytes = await downloadZip('https://example.com/a.zip', { fetchImpl, maxBytes: MAX });
        expect(isZipBytes(bytes)).toBe(true);
    });

    it('跨域被拒时给 zip-blocked，不能报成网络故障', async () => {
        const fetchImpl: FetchLike = async () => {
            throw new TypeError('Failed to fetch');
        };
        await expect(downloadZip('https://example.com/a.zip', { fetchImpl, maxBytes: MAX }))
            .rejects.toMatchObject({ code: 'zip-blocked' });
    });

    it('返回网页而不是 ZIP 时给 not-zip', async () => {
        const fetchImpl: FetchLike = async () => response({ body: '<html>sign in</html>' });
        await expect(downloadZip('https://example.com/a.zip', { fetchImpl, maxBytes: MAX }))
            .rejects.toMatchObject({ code: 'not-zip' });
    });

    it('404 报仓库/文件不存在', async () => {
        const fetchImpl: FetchLike = async () => response({ status: 404, body: 'not found' });
        await expect(downloadZip('https://example.com/a.zip', { fetchImpl, maxBytes: MAX }))
            .rejects.toMatchObject({ code: 'repo-not-found' });
    });

    it('声明体积超限时在读正文之前就拒绝', async () => {
        const fetchImpl: FetchLike = async () => response({
            body: zipBytes(),
            headers: { 'content-length': String(MAX + 1) },
        });
        await expect(downloadZip('https://example.com/a.zip', { fetchImpl, maxBytes: MAX }))
            .rejects.toMatchObject({ code: 'too-large' });
    });
});
