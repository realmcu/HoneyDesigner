/**
 * 工程根目录 .mcp.json 里 honeydesigner-mcp 一项的合并逻辑（纯函数，不碰文件系统）。
 *
 * 为什么要自动写：外部 AI 读画布选区靠这个 MCP，而 MCP 脚本在插件安装目录里，
 * 路径带版本号，插件一升级就变。让用户手配既难找又会在升级后悄悄失效——
 * 失效时 AI 不会报错，只会去翻旧截图、答错。所以打开工程时按当前插件路径写好，
 * 用户只需在 AI 工具里批准一次。
 *
 * 服务器名与 npm 包同名（honeydesigner-mcp），用户在 /mcp 列表里看到的、
 * 只用网页版时 `npx -y honeydesigner-mcp@latest` 配的，是同一个名字。
 *
 * 合并原则：.mcp.json 可能是用户自己写的，里面还有别的服务器。
 * - 只碰本扩展那一项，其余原样保留。
 * - 没有 → 加上。
 * - 指向某个插件目录里的 honeydesigner-mcp.js（旧版本）→ 改成当前路径，保留用户加的 env。
 * - 被用户改成了别的命令或脚本 → 不动。
 * - 文件不是合法 JSON → 不动（不能把用户的文件改坏）。
 */

/** 本扩展管理的服务器名；与 npm 包名一致 */
export const MCP_SERVER_NAME = 'honeydesigner-mcp';

/** 脚本在插件里的相对位置；也用来识别「这是我们写的那一项」 */
export const MCP_SCRIPT_RELATIVE_PATH = 'scripts/honeydesigner-mcp.js';

export interface McpServerEntry {
    command?: string;
    args?: unknown[];
    env?: Record<string, string>;
    [key: string]: unknown;
}

export type McpMergeResult =
    /** 需要写入：content 为新文件内容 */
    | { action: 'write'; content: string; reason: 'created' | 'added' | 'updated' }
    /** 已经是最新，不用写 */
    | { action: 'unchanged' }
    /** 不能动：用户改过 honeygui 一项，或文件不是合法 JSON */
    | { action: 'skip'; reason: 'userManaged' | 'invalidJson' };

/** 路径统一成正斜杠，跨平台写进 JSON 也不用转义反斜杠 */
export function toPosixPath(filePath: string): string {
    return filePath.replace(/\\/g, '/');
}

/** 当前插件对应的 honeygui 一项 */
export function buildServerEntry(extensionPath: string, env?: Record<string, string>): McpServerEntry {
    const script = `${toPosixPath(extensionPath).replace(/\/+$/, '')}/${MCP_SCRIPT_RELATIVE_PATH}`;
    return {
        command: 'node',
        args: [script],
        ...(env && Object.keys(env).length > 0 ? { env } : {}),
    };
}

/**
 * 这一项是不是本扩展写的：command 是 node，且唯一的参数指向某处的 scripts/honeydesigner-mcp.js。
 * 用户改成别的命令、加了别的参数，就算用户自己管理。
 */
export function isManagedEntry(entry: unknown): entry is McpServerEntry {
    if (!entry || typeof entry !== 'object') {
        return false;
    }
    const { command, args } = entry as McpServerEntry;
    if (command !== 'node' || !Array.isArray(args) || args.length !== 1 || typeof args[0] !== 'string') {
        return false;
    }
    return toPosixPath(args[0]).endsWith(`/${MCP_SCRIPT_RELATIVE_PATH}`);
}

function serialize(config: unknown): string {
    return `${JSON.stringify(config, null, 2)}\n`;
}

/**
 * 计算 .mcp.json 的新内容。
 * @param existing 现有文件内容；文件不存在时传 undefined
 * @param extensionPath 当前插件安装目录
 */
export function mergeMcpConfig(existing: string | undefined, extensionPath: string): McpMergeResult {
    if (existing === undefined || existing.trim() === '') {
        return {
            action: 'write',
            reason: 'created',
            content: serialize({ mcpServers: { [MCP_SERVER_NAME]: buildServerEntry(extensionPath) } }),
        };
    }

    let config: any;
    try {
        config = JSON.parse(existing);
    } catch {
        return { action: 'skip', reason: 'invalidJson' };
    }
    if (!config || typeof config !== 'object' || Array.isArray(config)) {
        return { action: 'skip', reason: 'invalidJson' };
    }

    const servers = config.mcpServers && typeof config.mcpServers === 'object' && !Array.isArray(config.mcpServers)
        ? config.mcpServers
        : undefined;
    const current = servers?.[MCP_SERVER_NAME];

    if (current === undefined) {
        const next = {
            ...config,
            mcpServers: { ...(servers || {}), [MCP_SERVER_NAME]: buildServerEntry(extensionPath) },
        };
        return { action: 'write', reason: 'added', content: serialize(next) };
    }

    if (!isManagedEntry(current)) {
        return { action: 'skip', reason: 'userManaged' };
    }

    // 保留用户自己加的 env（比如调试时换的端口）
    const desired = buildServerEntry(extensionPath, current.env);
    const desiredScript = desired.args![0] as string;
    if (toPosixPath(current.args![0] as string) === desiredScript) {
        return { action: 'unchanged' };
    }

    const next = {
        ...config,
        mcpServers: { ...servers, [MCP_SERVER_NAME]: { ...current, args: [desiredScript] } },
    };
    return { action: 'write', reason: 'updated', content: serialize(next) };
}

/**
 * aiAssets 关闭时的清理：只删本扩展写的那一项；删完 mcpServers 为空、
 * 且文件里没有别的内容，就整个文件删掉。
 * @returns 'delete' 删文件；{content} 改写；'unchanged' 不动
 */
export function removeManagedServer(existing: string): 'delete' | 'unchanged' | { content: string } {
    let config: any;
    try {
        config = JSON.parse(existing);
    } catch {
        return 'unchanged';
    }
    const servers = config?.mcpServers;
    if (!servers || typeof servers !== 'object' || !isManagedEntry(servers[MCP_SERVER_NAME])) {
        return 'unchanged';
    }
    const { [MCP_SERVER_NAME]: _removed, ...rest } = servers;
    const { mcpServers: _old, ...others } = config;
    if (Object.keys(rest).length === 0 && Object.keys(others).length === 0) {
        return 'delete';
    }
    return { content: serialize({ ...others, mcpServers: rest }) };
}
