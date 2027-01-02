/**
 * 方案（variants）：把工程存成快照，可以列出、采用（恢复）、删除。
 *
 * 每个方案一个目录 <project>/.honeygui/variants/<id>/：
 *   meta.json   方案信息（名称、说明、来源、时间、入口 HML、文件数、大小）
 *   files/      界面相关文件的副本：ui/、i18n/、assets/ 以及 project.json、styles.json
 *
 * src/ 与 build/ 是生成物，不进快照：采用后由设计器重新生成、转换资源即可。
 * 采用方案前自动把当前状态存成一版（source: 'auto'），所以采用不会丢东西。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/** 方案存放目录（相对工程根） */
export const VARIANTS_DIR = '.honeygui/variants';

/** 采用方案时整体替换的目录（设计本身） */
const REPLACED_DIRS = ['ui', 'i18n'];
/** 采用方案时只覆盖、不删除现有文件的目录（资源文件，多出来的不影响界面） */
const MERGED_DIRS = ['assets'];
/** 工程根下的文件：在快照里就恢复，styles.json 不在快照里就删掉（与快照一致） */
const MANAGED_FILES = ['project.json', 'styles.json'];

const ID_PATTERN = /^[A-Za-z0-9_-]{1,80}$/;

/** 自动备份最多留几个：再多的从最旧的删起（手动和 AI 存的方案从不自动删） */
export const MAX_AUTO_BACKUPS = 5;

function variantsRoot(ws) {
  return path.join(ws, '.honeygui', 'variants');
}

function isInside(parent, child) {
  const relative = path.relative(parent, child);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

/** 校验方案 id 并返回它的目录；不合法或不存在返回 undefined */
function variantDir(ws, id) {
  if (typeof id !== 'string' || !ID_PATTERN.test(id)) return undefined;
  const root = variantsRoot(ws);
  const dir = path.join(root, id);
  return isInside(root, dir) && fs.existsSync(dir) ? dir : undefined;
}

function readMeta(dir) {
  try {
    const meta = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8'));
    return meta && typeof meta === 'object' && typeof meta.id === 'string' ? meta : undefined;
  } catch {
    return undefined;
  }
}

/** 工程入口 HML（相对工程根）：project.json 的 mainHmlFile，否则 ui/ 下第一份 .hml */
function entryHmlOf(root) {
  try {
    const config = JSON.parse(fs.readFileSync(path.join(root, 'project.json'), 'utf8'));
    if (typeof config.mainHmlFile === 'string') {
      const candidate = config.mainHmlFile.replace(/\\/g, '/').replace(/^\/+/, '');
      if (candidate.startsWith('ui/') && candidate.endsWith('.hml') && fs.existsSync(path.join(root, candidate))) {
        return candidate;
      }
    }
  } catch {
    // project.json 缺失或损坏时退回扫描
  }
  const uiDir = path.join(root, 'ui');
  let files = [];
  try {
    files = fs.readdirSync(uiDir, { recursive: true }).map(String).filter(name => name.endsWith('.hml'));
  } catch {
    files = [];
  }
  files.sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b));
  return files.length > 0 ? `ui/${files[0].replace(/\\/g, '/')}` : undefined;
}

/** 目录（或文件）下的文件数与字节数 */
function measure(target) {
  let files = 0;
  let bytes = 0;
  const walk = current => {
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        files += 1;
        try {
          bytes += fs.statSync(full).size;
        } catch {
          // 统计不到不影响快照
        }
      }
    }
  };
  let stat;
  try {
    stat = fs.statSync(target);
  } catch {
    return { files, bytes };
  }
  if (stat.isDirectory()) walk(target);
  else { files = 1; bytes = stat.size; }
  return { files, bytes };
}

/** 新方案 id：按时间可排序，加随机后缀避免同一毫秒撞车 */
function nextId(ws) {
  const base = `v${Date.now().toString(36)}`;
  let id = base;
  let n = 1;
  while (fs.existsSync(path.join(variantsRoot(ws), id))) {
    id = `${base}-${n++}`;
  }
  return id;
}

/**
 * 保存顺序号：同一毫秒里存的几个方案 createdAt 相同，按时间排序会忽前忽后，
 * 「最新的」「当前的」就判断不稳。每次保存递增，进程内唯一且只增不减。
 */
let lastSeq = 0;
function nextSeq() {
  lastSeq = Math.max(lastSeq + 1, Date.now() * 1000);
  return lastSeq;
}

/** 新的在前：先比保存顺序号，旧方案没有它就退回 createdAt */
function newestFirst(a, b) {
  const sa = Number(a.seq) || (Number(a.createdAt) || 0) * 1000;
  const sb = Number(b.seq) || (Number(b.createdAt) || 0) * 1000;
  return sb - sa;
}

function defaultName(ws) {
  return `Variant ${countVariants(ws) + 1}`;
}

function countVariants(ws) {
  try {
    return fs.readdirSync(variantsRoot(ws), { withFileTypes: true }).filter(entry => entry.isDirectory()).length;
  } catch {
    return 0;
  }
}

/**
 * 设计内容的指纹：ui/、i18n/ 与 project.json、styles.json 的路径 + 内容哈希。
 * 用来判断「当前设计和哪个方案一样」。不含 assets/：采用方案时它只补不删，
 * 来回切换后不会和快照逐字相同，算进去就永远认不出当前方案。
 * 行尾统一成 \n 再算，编辑器改了换行风格不算改动。
 */
export function designFingerprint(root) {
  const hash = crypto.createHash('sha1');
  const files = [];
  const walk = (dir, prefix) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const relative = `${prefix}${entry.name}`;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full, `${relative}/`);
      else if (entry.isFile()) files.push([relative, full]);
    }
  };
  for (const relative of REPLACED_DIRS) walk(path.join(root, relative), `${relative}/`);
  for (const relative of MANAGED_FILES) {
    const full = path.join(root, relative);
    if (fs.existsSync(full) && fs.statSync(full).isFile()) files.push([relative, full]);
  }
  files.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  for (const [relative, full] of files) {
    let data;
    try {
      data = fs.readFileSync(full);
    } catch {
      continue;
    }
    // 文本文件统一行尾；二进制（字体、图片）原样
    const text = /\.(hml|json|xml|txt|csv|md)$/i.test(relative) ? Buffer.from(data.toString('utf8').replace(/\r\n/g, '\n')) : data;
    hash.update(relative).update('\0').update(text).update('\0');
  }
  return hash.digest('hex');
}

/** 方案快照的指纹：存在 meta.json 里，没有（旧方案）就现算一次并补写 */
function variantFingerprint(dir, meta) {
  if (typeof meta.fingerprint === 'string') return meta.fingerprint;
  const fingerprint = designFingerprint(path.join(dir, 'files'));
  try {
    fs.writeFileSync(path.join(dir, 'meta.json'), `${JSON.stringify({ ...meta, fingerprint }, null, 2)}\n`);
  } catch {
    // 补写失败下次再算
  }
  return fingerprint;
}

/** 最近一次切换到的方案 id（存在 .honeygui/variants/active.json，用来在同内容方案里认出用户选的那个） */
function readActive(ws) {
  try {
    const value = JSON.parse(fs.readFileSync(path.join(variantsRoot(ws), 'active.json'), 'utf8'));
    return value && typeof value.id === 'string' ? value.id : undefined;
  } catch {
    return undefined;
  }
}

function writeActive(ws, id) {
  try {
    fs.mkdirSync(variantsRoot(ws), { recursive: true });
    fs.writeFileSync(path.join(variantsRoot(ws), 'active.json'), `${JSON.stringify({ id, at: Date.now() })}\n`);
  } catch {
    // 记不下只影响「当前」标记落在哪个同内容方案上
  }
}

/**
 * 列出工程的全部方案，最新的在前。
 * 和当前设计内容一样的方案标 current: true。同内容有多个时，优先标最近一次切换到的那个，
 * 否则标最新的那个。
 */
export function listVariants(ws) {
  let entries;
  try {
    entries = fs.readdirSync(variantsRoot(ws), { withFileTypes: true });
  } catch {
    return [];
  }
  const variants = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(variantsRoot(ws), entry.name);
    const meta = readMeta(dir);
    if (meta && meta.id === entry.name) {
      variants.push({ ...meta, fingerprint: variantFingerprint(dir, meta) });
    }
  }
  variants.sort(newestFirst);
  const current = designFingerprint(ws);
  const matching = variants.filter(variant => variant.fingerprint === current);
  const active = readActive(ws);
  const currentId = (matching.find(variant => variant.id === active) || matching[0])?.id;
  return variants.map(variant => {
    const { fingerprint: _fingerprint, ...rest } = variant;
    return { ...rest, current: variant.id === currentId };
  });
}

/**
 * 把工程当前状态存成一个方案。
 * @param {string} ws 工程根目录（绝对路径）
 * @param {{ name?: string, note?: string, source?: 'manual'|'ai'|'auto', basedOn?: string }} [options]
 */
export function saveVariant(ws, options = {}) {
  const name = typeof options.name === 'string' && options.name.trim() !== ''
    ? options.name.trim().slice(0, 120)
    : defaultName(ws);
  const note = typeof options.note === 'string' ? options.note.trim().slice(0, 2000) : '';
  const source = ['manual', 'ai', 'auto'].includes(options.source) ? options.source : 'manual';
  // 同名的手动 / AI 方案已经有了就更新它，不再新建：「原版」这类基线每次让 AI 出方案都会再存一遍，
  // 新建就会堆出好几个同名的。自动备份不参与（它们的名字本来就会重复，也不该覆盖用户的方案）。
  const existing = source === 'auto'
    ? undefined
    : listVariants(ws).find(variant => variant.source !== 'auto' && variant.name === name);
  const id = existing?.id ?? nextId(ws);
  const root = variantsRoot(ws);
  const dir = path.join(root, id);
  // 先写到旁边的临时目录，写完再换上去：覆盖时中途失败不会把原来的快照弄坏。
  // 临时目录名带「.」，不符合方案 id 的格式，列方案时不会被当成方案。
  const staging = path.join(root, `${id}.saving`);
  fs.rmSync(staging, { recursive: true, force: true });
  const filesDir = path.join(staging, 'files');
  fs.mkdirSync(filesDir, { recursive: true });
  try {
    let files = 0;
    let bytes = 0;
    for (const relative of [...REPLACED_DIRS, ...MERGED_DIRS]) {
      const from = path.join(ws, relative);
      if (!fs.existsSync(from) || !fs.statSync(from).isDirectory()) continue;
      const to = path.join(filesDir, relative);
      fs.cpSync(from, to, { recursive: true, dereference: true });
      const measured = measure(to);
      files += measured.files;
      bytes += measured.bytes;
    }
    for (const relative of MANAGED_FILES) {
      const from = path.join(ws, relative);
      if (!fs.existsSync(from) || !fs.statSync(from).isFile()) continue;
      fs.copyFileSync(from, path.join(filesDir, relative));
      files += 1;
      bytes += fs.statSync(from).size;
    }
    // 入口按快照里的 project.json 算，不是按当前工程的
    const entryHml = entryHmlOf(filesDir) ?? entryHmlOf(ws);
    const meta = {
      id,
      name,
      note,
      source,
      createdAt: Date.now(),
      seq: nextSeq(),
      entryHml: entryHml ?? null,
      files,
      bytes,
      fingerprint: designFingerprint(filesDir),
      ...(typeof options.basedOn === 'string' && ID_PATTERN.test(options.basedOn) ? { basedOn: options.basedOn } : {}),
    };
    fs.writeFileSync(path.join(staging, 'meta.json'), `${JSON.stringify(meta, null, 2)}\n`);
    if (existing) fs.rmSync(dir, { recursive: true, force: true });
    fs.renameSync(staging, dir);
    // 以前留下的同名重复（这次修改之前每存一次就多一个）顺手清掉，只留这一个
    if (existing) {
      for (const variant of listVariants(ws)) {
        if (variant.id !== id && variant.source !== 'auto' && variant.name === name) deleteVariant(ws, variant.id);
      }
    }
    // 刚存的方案就是设计器里现在的内容（自动备份除外：它记的是切走之前的状态）
    if (source !== 'auto') writeActive(ws, id);
    return existing ? { ...meta, updated: true } : meta;
  } catch (error) {
    // 写到一半失败：删掉临时目录，不留半成品（覆盖时原来的快照还在）
    fs.rmSync(staging, { recursive: true, force: true });
    throw error;
  }
}

/**
 * 采用方案：把快照写回工程。
 * 默认先把当前状态存成一版备份，采用不会丢失现在的设计；但当前设计已经和某个方案
 * 一模一样时（例如在方案之间来回切换对比）不再备份，免得列表里堆满重复的备份。
 * @returns {{ ok: true, applied: object, backup: object | null } | { ok: false, code: string, message: string }}
 */
export function applyVariant(ws, id, options = {}) {
  const dir = variantDir(ws, id);
  const meta = dir ? readMeta(dir) : undefined;
  if (!dir || !meta) {
    return { ok: false, code: 'VARIANT_NOT_FOUND', message: `no variant "${String(id)}"` };
  }
  const filesDir = path.join(dir, 'files');
  if (!fs.existsSync(filesDir) || !fs.statSync(filesDir).isDirectory()) {
    return { ok: false, code: 'VARIANT_CORRUPT', message: `variant "${id}" has no files` };
  }
  let backup = null;
  const alreadySaved = options.backup !== false && listVariants(ws).some(variant => variant.current);
  if (options.backup !== false && !alreadySaved) {
    backup = saveVariant(ws, {
      name: `自动备份：切换到「${meta.name}」前`,
      note: `切换到方案「${meta.name}」前自动保存的当前设计`,
      source: 'auto',
      basedOn: meta.id,
    });
    // 自动备份只留最近几个，免得占空间；刚存的这个不会被删
    pruneAutoBackups(ws, MAX_AUTO_BACKUPS);
  }
  // ui/、i18n/ 整体替换为快照里的内容；快照里没有这两个目录就清空
  for (const relative of REPLACED_DIRS) {
    const target = path.join(ws, relative);
    const source = path.join(filesDir, relative);
    fs.rmSync(target, { recursive: true, force: true });
    if (fs.existsSync(source)) {
      fs.cpSync(source, target, { recursive: true });
    }
  }
  // assets/ 只覆盖快照里有的文件，工程里多出来的资源保留（其他界面可能还在引用）
  for (const relative of MERGED_DIRS) {
    const source = path.join(filesDir, relative);
    if (fs.existsSync(source)) {
      fs.cpSync(source, path.join(ws, relative), { recursive: true, force: true });
    }
  }
  for (const relative of MANAGED_FILES) {
    const source = path.join(filesDir, relative);
    const target = path.join(ws, relative);
    if (fs.existsSync(source)) {
      fs.copyFileSync(source, target);
    } else if (relative === 'styles.json') {
      // 快照里没有共享样式文件：删掉，保证与快照一致
      fs.rmSync(target, { force: true });
    }
  }
  writeActive(ws, meta.id);
  return { ok: true, applied: meta, backup };
}

// ---------------------------------------------------------------------------
// 对比：在几个方案之间预览，最后要么「用这一版」，要么「放弃」回到开始前
// ---------------------------------------------------------------------------
//
// 设计器只能显示工程目录里的内容，所以预览一个方案就得把它写进工程。为了不让「点一下看看」
// 变成「已经替换了」，预览放在一次对比里：开始时记下起点（起点没存过就先存一份），
// 预览随便点；结束时用户明确选「用这一版」才保留，「放弃」就把起点写回去。
// 对比状态存在 compare.json，刷新面板、重启 DSH 后都还在，不会默默停在最后点过的那一版。

function compareFile(ws) {
  return path.join(variantsRoot(ws), 'compare.json');
}

/** 当前对比状态：{ startId, startedAt, previewId }；没有在对比时为 null */
export function readCompare(ws) {
  try {
    const value = JSON.parse(fs.readFileSync(compareFile(ws), 'utf8'));
    if (!value || typeof value.startId !== 'string' || !variantDir(ws, value.startId)) return null;
    return {
      startId: value.startId,
      startedAt: Number(value.startedAt) || 0,
      previewId: typeof value.previewId === 'string' && variantDir(ws, value.previewId) ? value.previewId : value.startId,
    };
  } catch {
    return null;
  }
}

function writeCompare(ws, compare) {
  fs.mkdirSync(variantsRoot(ws), { recursive: true });
  fs.writeFileSync(compareFile(ws), `${JSON.stringify(compare)}\n`);
}

function clearCompare(ws) {
  fs.rmSync(compareFile(ws), { force: true });
}

/**
 * 开始对比：记下起点。当前设计已经是某个方案就用它，否则先存一份「对比前的设计」。
 * 已经在对比中时原样返回。
 */
export function startCompare(ws) {
  const existing = readCompare(ws);
  if (existing) return { ok: true, compare: existing, created: null };
  let start = listVariants(ws).find(variant => variant.current);
  let created = null;
  if (!start) {
    created = saveVariant(ws, {
      name: '对比前的设计',
      note: '开始对比时自动保存，放弃对比会回到这里',
      source: 'auto',
    });
    pruneAutoBackups(ws, MAX_AUTO_BACKUPS);
    start = created;
  }
  const compare = { startId: start.id, startedAt: Date.now(), previewId: start.id };
  writeCompare(ws, compare);
  return { ok: true, compare, created };
}

/** 对比中预览一个方案：写进工程让设计器显示，不备份（起点已经存好了） */
export function previewVariant(ws, id) {
  const compare = readCompare(ws) || startCompare(ws).compare;
  const result = applyVariant(ws, id, { backup: false });
  if (!result.ok) return result;
  writeCompare(ws, { ...compare, previewId: result.applied.id });
  return { ok: true, compare: { ...compare, previewId: result.applied.id }, applied: result.applied };
}

/** 用这一版：保留正在预览的方案，结束对比 */
export function keepCompare(ws) {
  const compare = readCompare(ws);
  if (!compare) return { ok: false, code: 'NOT_COMPARING', message: 'not comparing' };
  clearCompare(ws);
  const kept = listVariants(ws).find(variant => variant.id === compare.previewId) || null;
  return { ok: true, kept };
}

/** 放弃对比：把起点写回工程，结束对比 */
export function cancelCompare(ws) {
  const compare = readCompare(ws);
  if (!compare) return { ok: false, code: 'NOT_COMPARING', message: 'not comparing' };
  const result = applyVariant(ws, compare.startId, { backup: false });
  clearCompare(ws);
  if (!result.ok) return result;
  return { ok: true, restored: result.applied };
}

/**
 * 自动备份超过 keep 个时，从最旧的删起。只动 source 为 auto 的方案。
 * @returns {string[]} 被删掉的方案 id
 */
export function pruneAutoBackups(ws, keep = MAX_AUTO_BACKUPS) {
  // 对比的起点不能删：放弃对比要靠它回到开始前
  const protectedId = readCompare(ws)?.startId;
  const backups = listVariants(ws).filter(variant => variant.source === 'auto' && variant.id !== protectedId);
  const deleted = [];
  for (const variant of backups.slice(Math.max(0, keep))) {
    if (deleteVariant(ws, variant.id).ok) deleted.push(variant.id);
  }
  return deleted;
}

/**
 * 清理全部自动备份。和当前设计一样的那份保留：删了它，设计器里正在用的内容就没有存档了。
 * @returns {{ ok: true, deleted: string[], kept: string | null }}
 */
export function cleanAutoBackups(ws) {
  const deleted = [];
  let kept = null;
  const protectedId = readCompare(ws)?.startId;
  for (const variant of listVariants(ws)) {
    if (variant.source !== 'auto') continue;
    if (variant.current || variant.id === protectedId) {
      kept = variant.id;
      continue;
    }
    if (deleteVariant(ws, variant.id).ok) deleted.push(variant.id);
  }
  return { ok: true, deleted, kept };
}

/**
 * 合并重复方案：名字相同、内容也完全相同的手动 / AI 方案只留一个（以前每次让 AI 出方案都会多存一个「原版」）。
 * 内容一样，删掉的那些不会丢任何东西。留哪个：对比起点 > 正在预览 > 最近切换到的 > 最新的；
 * 对比状态里指向被删方案的，改指向留下的那个。
 * @returns {string[]} 被删掉的方案 id
 */
export function dedupeVariants(ws) {
  const groups = new Map();
  for (const variant of listVariants(ws)) {
    if (variant.source === 'auto') continue;
    const dir = path.join(variantsRoot(ws), variant.id);
    const meta = readMeta(dir);
    if (!meta) continue;
    const key = `${variant.name}\u0000${variantFingerprint(dir, meta)}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(variant);
  }
  const compare = readCompare(ws);
  const active = readActive(ws);
  const deleted = [];
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const keep = group.find(v => v.id === compare?.startId)
      || group.find(v => v.id === compare?.previewId)
      || group.find(v => v.id === active)
      || group[0];
    for (const variant of group) {
      if (variant.id === keep.id) continue;
      if (compare) {
        if (compare.startId === variant.id) compare.startId = keep.id;
        if (compare.previewId === variant.id) compare.previewId = keep.id;
        writeCompare(ws, compare);
      }
      if (readActive(ws) === variant.id) writeActive(ws, keep.id);
      fs.rmSync(path.join(variantsRoot(ws), variant.id), { recursive: true, force: true });
      deleted.push(variant.id);
    }
  }
  return deleted;
}

/** 删除一个方案（只删 .honeygui/variants 下的快照，不动工程文件） */
export function deleteVariant(ws, id) {
  const dir = variantDir(ws, id);
  if (!dir) {
    return { ok: false, code: 'VARIANT_NOT_FOUND', message: `no variant "${String(id)}"` };
  }
  const compare = readCompare(ws);
  if (compare?.startId === id) {
    return { ok: false, code: 'COMPARE_START', message: '这是正在对比的起点，先结束对比再删' };
  }
  if (compare && compare.previewId === id && compare.previewId !== compare.startId) {
    return { ok: false, code: 'COMPARE_PREVIEW', message: '正在预览这一版，先选「用这一版」或「放弃」再删' };
  }
  fs.rmSync(dir, { recursive: true, force: true });
  return { ok: true, deleted: id };
}

/** 读方案里的入口 HML 原文（启动页/方案列表画缩略图用） */
export function readVariantHml(ws, id) {
  const dir = variantDir(ws, id);
  const meta = dir ? readMeta(dir) : undefined;
  if (!dir || !meta) {
    return { ok: false, code: 'VARIANT_NOT_FOUND', message: `no variant "${String(id)}"` };
  }
  const filesDir = path.join(dir, 'files');
  const candidates = [meta.entryHml, entryHmlOf(filesDir)].filter(item => typeof item === 'string' && item !== '');
  for (const relative of candidates) {
    const absolute = path.join(filesDir, relative.replace(/\\/g, '/'));
    if (isInside(filesDir, absolute) && fs.existsSync(absolute) && fs.statSync(absolute).isFile()) {
      return { ok: true, path: relative, content: fs.readFileSync(absolute, 'utf8') };
    }
  }
  return { ok: false, code: 'NO_HML', message: `variant "${id}" has no HML file` };
}
