#!/usr/bin/env node
/**
 * 生成 DSH 插件市场索引（plugin market index, format 1）。
 *
 *   node dsh-plugin/scripts/market-index.mjs --out dist/web/market/index.json
 *   node dsh-plugin/scripts/market-index.mjs --source git --commit <40位SHA> --out dist/web/market/index-dev.json
 *
 * 索引就是一个静态 JSON：DSH 的 Discover 页读它，用户看到条目后按里面的
 * `source` 装包（npm 版本里给出的 spec 是 `name@version`，git 是 pin 到 commit 的 URL）。
 * 所以索引本身可以放在任何静态地址上；这个仓库放在 GitHub Pages 的 `market/` 下。
 *
 * 版本来源：
 *   --source npm（默认）  从 registry 读该包已发布的全部版本，含预发布版
 *                        （DSH 默认挑最高的非预发布版，需要灰度的人自己在版本列表里选预发布版）
 *   --source git          只列一个版本，pin 到 --commit，从 git 装；
 *                        要求 dsh-plugin/web 与 dsh-plugin/engine 已被 git 跟踪，否则装出来没有设计器
 *   --source auto         有 npm 版本就列 npm，当前版本不在 npm 上时补一个 git 条目兜底
 *                        （Deploy Web Designer 用这个：npm 不可用时照样能分发）
 *
 * 产出会用 @deepseek-ai/dsh-plugin-market-index 校验；本地没装这个包时退回到内置的最小校验，
 * 并打印一行提示（CI 里会先装它再跑，所以发布路径上一定有官方校验）。
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PKG_DIR = path.resolve(HERE, '..');
const REPO = path.resolve(PKG_DIR, '..');

/** format 1 里内联图标的解码上限 */
const MAX_INLINE_ICON_BYTES = 32 * 1024;
/** 读 registry 的超时 */
const FETCH_TIMEOUT_MS = 15000;

const pkg = JSON.parse(readFileSync(path.join(PKG_DIR, 'package.json'), 'utf8'));

function fail(message) {
  console.error(`market-index: ${message}`);
  process.exit(1);
}

function parseArgs(argv) {
  const options = { out: path.join(REPO, 'dist', 'market', 'index.json'), source: 'npm' };
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index];
    const next = () => {
      const value = argv[++index];
      if (value === undefined || value.startsWith('--')) fail(`${argument} 缺少取值`);
      return value;
    };
    switch (argument) {
      case '--out': options.out = path.resolve(next()); break;
      case '--source': {
        const source = next();
        if (source !== 'npm' && source !== 'git' && source !== 'auto') fail(`--source 只支持 npm、git 或 auto，收到 ${source}`);
        options.source = source;
        break;
      }
      case '--commit': options.commit = next(); break;
      case '--registry': options.registry = next(); break;
      case '--repository-url': options.repositoryUrl = next(); break;
      case '--allow-unpublished': options.allowUnpublished = true; break;
      case '--help':
      case '-h':
        console.log('用法: market-index.mjs [--out <file>] [--source npm|git|auto] [--commit <sha>] [--registry <url>] [--allow-unpublished]');
        process.exit(0);
        break;
      default:
        fail(`不认识的参数 ${argument}`);
    }
  }
  return options;
}

/** SemVer 优先级比较；只覆盖索引需要的部分（数字段 + 预发布标识） */
function compareVersions(left, right) {
  const parse = value => {
    const withoutBuild = String(value).split('+')[0].trim();
    const dash = withoutBuild.indexOf('-');
    const core = dash === -1 ? withoutBuild : withoutBuild.slice(0, dash);
    const prerelease = dash === -1 ? '' : withoutBuild.slice(dash + 1);
    return {
      core: core.split('.').map(part => Number(part) || 0),
      prerelease: prerelease === '' ? [] : prerelease.split('.'),
    };
  };
  const a = parse(left);
  const b = parse(right);
  for (let index = 0; index < Math.max(a.core.length, b.core.length); index++) {
    const difference = (a.core[index] ?? 0) - (b.core[index] ?? 0);
    if (difference !== 0) return difference;
  }
  // 有预发布标识的版本优先级更低
  if (a.prerelease.length === 0 || b.prerelease.length === 0) {
    return b.prerelease.length - a.prerelease.length;
  }
  for (let index = 0; index < Math.max(a.prerelease.length, b.prerelease.length); index++) {
    const x = a.prerelease[index];
    const y = b.prerelease[index];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const xNumber = /^\d+$/.test(x);
    const yNumber = /^\d+$/.test(y);
    if (xNumber && yNumber) {
      const difference = Number(x) - Number(y);
      if (difference !== 0) return difference;
      continue;
    }
    // 数字标识优先级低于字母数字标识
    if (xNumber !== yNumber) return xNumber ? -1 : 1;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

const isSemver = value => /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(String(value ?? ''));

/** 读插件自带的 locale 文件，拿到本地化标题和简介（英文必填） */
function localizedMeta() {
  const read = file => {
    try {
      return JSON.parse(readFileSync(path.join(PKG_DIR, 'locale', file), 'utf8')).meta ?? {};
    } catch {
      return {};
    }
  };
  const en = read('en.json');
  const zh = read('zh.json');
  const title = en.title ?? pkg.name;
  const description = en.description ?? pkg.description ?? '';
  return {
    title: { en: title, ...(zh.title ? { zh: zh.title } : {}) },
    description: { en: description, ...(zh.description ? { zh: zh.description } : {}) },
  };
}

/** 图标内联成 data URL：索引和包不必同源，也不依赖图标托管 */
function inlineIcon() {
  const iconPath = path.join(PKG_DIR, 'icon.svg');
  if (!existsSync(iconPath)) return undefined;
  // 统一成 LF 再编码：仓库里检出的是 CRLF，直接内联会白白多出几段
  const svg = readFileSync(iconPath, 'utf8').replace(/\r\n/g, '\n');
  const bytes = Buffer.from(svg, 'utf8');
  if (bytes.byteLength > MAX_INLINE_ICON_BYTES) return undefined;
  return `data:image/svg+xml;base64,${bytes.toString('base64')}`;
}

function repositoryUrl(options) {
  if (options.repositoryUrl) return options.repositoryUrl;
  const raw = pkg.repository?.url ?? 'git+https://github.com/realmcu/HoneyDesigner.git';
  return raw.replace(/^git\+/, '').replace(/\.git$/, '');
}

/** 从 registry 读已发布版本；未发布（404）按需回退到本地版本 */
async function readRegistryVersions(options) {
  const registry = (options.registry ?? 'https://registry.npmjs.org').replace(/\/+$/, '');
  const url = `${registry}/${pkg.name.replace('/', '%2F')}`;
  try {
    // 要完整文档：install-v1 精简文档没有 time，发布时间的退路会把所有版本写成「现在」
    const response = await fetch(url, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (response.status === 404) {
      if (!options.allowUnpublished) fail(`${pkg.name} 在 ${registry} 上还没有发布任何版本（首次发布前用 --allow-unpublished 预览索引）`);
      console.warn(`market-index: ${pkg.name} 尚未发布，索引里先写本地版本 ${pkg.version}`);
      return [{ version: pkg.version, publishedAt: Date.now() }];
    }
    if (!response.ok) fail(`读 registry 失败：HTTP ${response.status} ${url}`);
    const document = await response.json();
    const versions = Object.keys(document.versions ?? {});
    if (versions.length === 0) fail(`${pkg.name} 在 registry 上没有版本`);
    return versions.map(version => ({
      version,
      // 上面要的是完整文档，time 应该齐全；万一缺某个版本，仍退回当前时间
      publishedAt: Date.parse(document.time?.[version] ?? '') || Date.now(),
    }));
  } catch (error) {
    if (!options.allowUnpublished) fail(`读 registry 失败：${error instanceof Error ? error.message : String(error)}`);
    console.warn(`market-index: 读 registry 失败（${error instanceof Error ? error.message : String(error)}），索引里先写本地版本 ${pkg.version}`);
    return [{ version: pkg.version, publishedAt: Date.now() }];
  }
}

/** auto 模式用：registry 上没有这个包（404 或读失败）时返回 null，交给 git 来源兜底 */
async function tryReadRegistryVersions(options) {
  const registry = (options.registry ?? 'https://registry.npmjs.org').replace(/\/+$/, '');
  const url = `${registry}/${pkg.name.replace('/', '%2F')}`;
  try {
    const response = await fetch(url, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!response.ok) return null;
    const document = await response.json();
    const versions = Object.keys(document.versions ?? {});
    if (versions.length === 0) return null;
    return versions.map(version => ({
      version,
      publishedAt: Date.parse(document.time?.[version] ?? '') || Date.now(),
    }));
  } catch {
    return null;
  }
}

/** git 来源要求产物已被跟踪，否则装出来的插件没有设计器和引擎 */
function assertArtifactsTracked(commit) {
  const required = ['dsh-plugin/web/index.html', 'dsh-plugin/engine/generate.mjs'];
  let tracked;
  try {
    tracked = execFileSync('git', ['ls-tree', '-r', '--name-only', commit], { cwd: REPO, encoding: 'utf8' }).split('\n');
  } catch (error) {
    fail(`读不到 commit ${commit} 的文件清单（不在 git 仓库里，或该 commit 不存在）：${error instanceof Error ? error.message : String(error)}`);
  }
  const missing = required.filter(file => !tracked.includes(file));
  if (missing.length > 0) {
    fail(
      `git 来源要求产物入库，但 ${commit} 里没有 ${missing.join('、')}。\n`
      + '  先跑 npm run build:dsh-plugin，再把 dsh-plugin/web 与 dsh-plugin/engine 提交进仓库；\n'
      + '  否则用 --source npm 发预发布版做灰度。',
    );
  }
}

/** git 来源的一个版本条目：pin 到 commit，path 指向仓库里的 dsh-plugin 子目录 */
function gitVersion(options, engines) {
  const commit = String(options.commit ?? '');
  if (!/^[0-9a-f]{40}$/.test(commit)) fail('--source git/auto 需要 --commit <40 位小写 commit SHA>');
  assertArtifactsTracked(commit);
  return {
    version: pkg.version,
    publishTimestamp: Math.floor(Date.now() / 1000),
    source: { type: 'git', url: `${repositoryUrl(options)}.git`, commit, path: 'dsh-plugin' },
    engines,
  };
}

async function buildIndex(options) {
  const engines = { dsh: pkg.engines?.dsh ?? '*' };
  let versions;

  if (options.source === 'git') {
    versions = [gitVersion(options, engines)];
  } else if (options.source === 'auto') {
    // npm 上有版本就用 npm（用户装得更快）；当前版本还没发到 npm 时补一个 git 条目兜底
    const published = await tryReadRegistryVersions(options);
    if (!published) {
      versions = [gitVersion(options, engines)];
    } else {
      versions = published.map(entry => ({
        version: entry.version,
        publishTimestamp: Math.floor(entry.publishedAt / 1000),
        source: { type: 'npm' },
        engines,
      }));
      if (!published.some(entry => entry.version === pkg.version)) {
        versions.push(gitVersion(options, engines));
      }
    }
  } else {
    const published = await readRegistryVersions(options);
    versions = published.map(entry => ({
      version: entry.version,
      publishTimestamp: Math.floor(entry.publishedAt / 1000),
      source: { type: 'npm' },
      engines,
    }));
  }

  versions.sort((a, b) => compareVersions(b.version, a.version));
  const seen = new Set();
  versions = versions.filter(entry => {
    if (seen.has(entry.version)) return false;
    seen.add(entry.version);
    return true;
  });

  const localized = localizedMeta();
  const icon = inlineIcon();
  return {
    format: 1,
    title: { en: 'HoneyGUI', ...(localized.title.zh ? { zh: 'HoneyGUI' } : {}) },
    description: {
      en: 'Plugins for HoneyGUI projects.',
      ...(localized.description.zh ? { zh: 'HoneyGUI 工程相关的 DSH 插件。' } : {}),
    },
    plugins: [{
      name: pkg.name,
      title: localized.title,
      description: localized.description,
      ...(icon ? { icon } : {}),
      author: 'HoneyGUI',
      homepage: pkg.homepage,
      repository: { url: repositoryUrl(options), directory: 'dsh-plugin' },
      metadata: { keywords: pkg.keywords ?? [] },
      versions,
    }],
  };
}

/** 内置的最小校验：官方校验器缺席时至少挡住结构性错误 */
function assertIndexShape(index) {
  const complaints = [];
  const localized = value => typeof value === 'string'
    || (value !== null && typeof value === 'object' && typeof value.en === 'string');
  const httpUrl = value => typeof value === 'string' && /^https?:\/\/[^\s]+$/.test(value);
  const push = message => complaints.push(message);

  if (index.format !== 1) push('format 必须是 1');
  if (!localized(index.title)) push('title 缺少英文文案');
  if (!Array.isArray(index.plugins) || index.plugins.length === 0) push('plugins 不能为空');

  for (const [index0, plugin] of (index.plugins ?? []).entries()) {
    const at = `plugins[${index0}]`;
    if (typeof plugin.name !== 'string' || plugin.name === '') push(`${at}.name 缺失`);
    if (plugin.title !== undefined && !localized(plugin.title)) push(`${at}.title 缺少英文文案`);
    if (plugin.description !== undefined && !localized(plugin.description)) push(`${at}.description 缺少英文文案`);
    if (plugin.homepage !== undefined && !httpUrl(plugin.homepage)) push(`${at}.homepage 不是 http(s) URL`);
    if (plugin.repository !== undefined && !httpUrl(plugin.repository?.url)) push(`${at}.repository.url 不是 http(s) URL`);
    if (!Array.isArray(plugin.versions) || plugin.versions.length === 0) push(`${at}.versions 不能为空`);
    if (plugin.versions?.length > 1) {
      for (let index1 = 1; index1 < plugin.versions.length; index1++) {
        if (compareVersions(plugin.versions[index1 - 1].version, plugin.versions[index1].version) <= 0) {
          push(`${at}.versions 必须按版本降序排列`);
          break;
        }
      }
    }
    for (const [index1, version] of (plugin.versions ?? []).entries()) {
      const versionAt = `${at}.versions[${index1}]`;
      if (!isSemver(version.version)) push(`${versionAt}.version 不是 SemVer`);
      if (!Number.isInteger(version.publishTimestamp) || version.publishTimestamp <= 0) {
        push(`${versionAt}.publishTimestamp 必须是正整数（Unix 秒）`);
      }
      if (version.source?.type === 'npm') {
        if (version.source.registry !== undefined && !httpUrl(version.source.registry)) push(`${versionAt}.source.registry 不是 http(s) URL`);
      } else if (version.source?.type === 'git') {
        if (!httpUrl(version.source.url)) push(`${versionAt}.source.url 不是 http(s) URL`);
        if (!/^[0-9a-f]{40}$/.test(String(version.source.commit ?? ''))) push(`${versionAt}.source.commit 不是 40 位 SHA`);
      } else {
        push(`${versionAt}.source.type 必须是 npm 或 git`);
      }
      if (version.engines?.dsh !== undefined && typeof version.engines.dsh !== 'string') push(`${versionAt}.engines.dsh 必须是字符串`);
    }
  }

  if (complaints.length > 0) fail(`索引不符合 format 1：\n  - ${complaints.join('\n  - ')}`);
}

/** 优先用官方校验器；本地没装就退回内置校验 */
async function validate(index) {
  try {
    const module = await import('@deepseek-ai/dsh-plugin-market-index');
    module.parseMarketIndex(index, 'https://example.invalid/index.json');
    console.log('market-index: 已通过 @deepseek-ai/dsh-plugin-market-index 校验');
  } catch (error) {
    if (error && error.code === 'ERR_MODULE_NOT_FOUND') {
      assertIndexShape(index);
      console.log('market-index: 未安装官方校验器，已用内置校验（CI 上会跑官方校验）');
      return;
    }
    const path_ = error && error.path ? `（位置 ${error.path}）` : '';
    fail(`官方校验器判定索引不合法${path_}：${error instanceof Error ? error.message : String(error)}`);
  }
}

const options = parseArgs(process.argv.slice(2));
const index = await buildIndex(options);
await validate(index);

mkdirSync(path.dirname(options.out), { recursive: true });
writeFileSync(options.out, `${JSON.stringify(index, null, 2)}\n`, 'utf8');

const versions = index.plugins[0].versions;
const size = statSync(options.out).size;
console.log(`market-index: ${path.relative(process.cwd(), options.out) || options.out} (${(size / 1024).toFixed(1)} KB)`);
console.log(`market-index: ${pkg.name} 来源 ${options.source}，${versions.length} 个版本（最新 ${versions[0].version}）`);
