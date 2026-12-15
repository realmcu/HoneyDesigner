/**
 * 工程 .mcp.json 的 honeydesigner-mcp 一项合并逻辑。
 *
 * 文件可能是用户自己写的：只能动本扩展那一项，其它服务器、用户改过的配置、
 * 写坏的 JSON 都不能碰。插件升级后路径必须跟着改，否则 AI 不会报错、只会答错。
 */
import { mergeMcpConfig, removeManagedServer, isManagedEntry, MCP_SERVER_NAME } from '../../core/mcpConfig';

const EXT_218 = 'C:\\Users\\dev\\.vscode\\extensions\\honeygui-visual-designer.honeygui-visual-designer-2.2.18';
const EXT_219 = 'C:\\Users\\dev\\.vscode\\extensions\\honeygui-visual-designer.honeygui-visual-designer-2.2.19';
const SCRIPT_218 = 'C:/Users/dev/.vscode/extensions/honeygui-visual-designer.honeygui-visual-designer-2.2.18/scripts/honeydesigner-mcp.js';
const SCRIPT_219 = 'C:/Users/dev/.vscode/extensions/honeygui-visual-designer.honeygui-visual-designer-2.2.19/scripts/honeydesigner-mcp.js';

const managed = (script: string, extra: Record<string, unknown> = {}) => ({ command: 'node', args: [script], ...extra });

function parse(result: ReturnType<typeof mergeMcpConfig>): any {
  if (result.action !== 'write') {
    throw new Error(`expected write, got ${result.action}`);
  }
  return JSON.parse(result.content);
}

describe('mergeMcpConfig', () => {
  it('服务器名与 npm 包同名', () => {
    expect(MCP_SERVER_NAME).toBe('honeydesigner-mcp');
  });

  it('没有文件时新建，路径用正斜杠', () => {
    const result = mergeMcpConfig(undefined, EXT_218);
    expect(result).toMatchObject({ action: 'write', reason: 'created' });
    expect(parse(result)).toEqual({ mcpServers: { 'honeydesigner-mcp': managed(SCRIPT_218) } });
  });

  it('用户已有别的服务器：加上本扩展一项，其它原样保留', () => {
    const existing = JSON.stringify({ mcpServers: { github: { command: 'gh-mcp' } }, extra: 1 });
    const config = parse(mergeMcpConfig(existing, EXT_218));
    expect(config.mcpServers.github).toEqual({ command: 'gh-mcp' });
    expect(config.mcpServers['honeydesigner-mcp'].args).toEqual([SCRIPT_218]);
    expect(config.extra).toBe(1);
  });

  it('已是当前版本：不重写', () => {
    const existing = JSON.stringify({ mcpServers: { 'honeydesigner-mcp': managed(SCRIPT_218) } });
    expect(mergeMcpConfig(existing, EXT_218)).toEqual({ action: 'unchanged' });
  });

  it('插件升级后：改到新路径，保留用户加的 env', () => {
    const existing = JSON.stringify({
      mcpServers: { 'honeydesigner-mcp': managed(SCRIPT_218, { env: { HONEYGUI_API_PORT: '38925' } }) },
    });
    const result = mergeMcpConfig(existing, EXT_219);
    expect(result).toMatchObject({ action: 'write', reason: 'updated' });
    expect(parse(result).mcpServers['honeydesigner-mcp']).toEqual(managed(SCRIPT_219, { env: { HONEYGUI_API_PORT: '38925' } }));
  });

  it('旧路径是反斜杠写法也认得出来', () => {
    const existing = JSON.stringify({
      mcpServers: { 'honeydesigner-mcp': managed(`${EXT_218}\\scripts\\honeydesigner-mcp.js`) },
    });
    expect(mergeMcpConfig(existing, EXT_218)).toEqual({ action: 'unchanged' });
  });

  it('用户把本扩展一项改成了 npx：不动', () => {
    const existing = JSON.stringify({ mcpServers: { 'honeydesigner-mcp': { command: 'npx', args: ['-y', 'honeydesigner-mcp@latest'] } } });
    expect(mergeMcpConfig(existing, EXT_218)).toEqual({ action: 'skip', reason: 'userManaged' });
  });

  it('文件不是合法 JSON：不动', () => {
    expect(mergeMcpConfig('{ "mcpServers": ', EXT_218)).toEqual({ action: 'skip', reason: 'invalidJson' });
  });
});

describe('removeManagedServer', () => {
  it('只剩本扩展一项：整个文件删掉', () => {
    const existing = JSON.stringify({ mcpServers: { 'honeydesigner-mcp': managed(SCRIPT_218) } });
    expect(removeManagedServer(existing)).toBe('delete');
  });

  it('还有别的服务器：只摘掉本扩展一项', () => {
    const existing = JSON.stringify({
      mcpServers: { 'honeydesigner-mcp': managed(SCRIPT_218), github: { command: 'gh-mcp' } },
    });
    const result = removeManagedServer(existing);
    expect(result).not.toBe('delete');
    expect(JSON.parse((result as { content: string }).content)).toEqual({ mcpServers: { github: { command: 'gh-mcp' } } });
  });

  it('用户自己写的一项：不删', () => {
    const existing = JSON.stringify({ mcpServers: { 'honeydesigner-mcp': { command: 'npx', args: ['-y', 'honeydesigner-mcp@latest'] } } });
    expect(removeManagedServer(existing)).toBe('unchanged');
  });
});

describe('isManagedEntry', () => {
  it('多带了参数就算用户自己管理', () => {
    expect(isManagedEntry({ command: 'node', args: [SCRIPT_218, '--debug'] })).toBe(false);
  });

  it('指向别的脚本文件就不是本扩展的', () => {
    expect(isManagedEntry({ command: 'node', args: ['C:/tools/other-mcp.js'] })).toBe(false);
  });
});
