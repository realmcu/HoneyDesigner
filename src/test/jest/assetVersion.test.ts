/**
 * 资源包标识要能稳定复现：生成代码时算一次写进入口文件，打包 romfs 时再算一次写进
 * version.txt，两次结果必须相同——否则每次编译都会报「资源包不匹配」。
 * 所以这里重点验证「同一份资源必然得到同一个值」和各种改动都会改变值。
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { computeAssetId, formatVersionFile, ROMFS_VERSION_FILE } from '../../common/AssetVersion';

const tempDirs: string[] = [];

function makeAssets(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asset-version-'));
  tempDirs.push(dir);
  for (const [name, content] of Object.entries(files)) {
    const full = path.join(dir, name);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf-8');
  }
  return dir;
}

afterAll(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('computeAssetId', () => {
  it('returns the same id for the same content written in a different order', () => {
    const a = makeAssets({ 'b.png': 'b', 'a.png': 'a', 'n/f.bin': 'f' });
    const b = makeAssets({ 'n/f.bin': 'f', 'a.png': 'a', 'b.png': 'b' });
    expect(computeAssetId(a)).toBe(computeAssetId(b));
  });

  it('returns a 16 character hex string', () => {
    expect(computeAssetId(makeAssets({ 'a.png': 'a' }))).toMatch(/^[0-9a-f]{16}$/);
  });

  it('changes when file content changes', () => {
    const before = computeAssetId(makeAssets({ 'a.png': 'a' }));
    const after = computeAssetId(makeAssets({ 'a.png': 'changed' }));
    expect(after).not.toBe(before);
  });

  it('changes when a file is added', () => {
    const before = computeAssetId(makeAssets({ 'a.png': 'a' }));
    const after = computeAssetId(makeAssets({ 'a.png': 'a', 'b.png': 'b' }));
    expect(after).not.toBe(before);
  });

  it('changes when a file is renamed', () => {
    const before = computeAssetId(makeAssets({ 'a.png': 'x' }));
    const after = computeAssetId(makeAssets({ 'b.png': 'x' }));
    expect(after).not.toBe(before);
  });

  it('is not fooled by swapping content between two files', () => {
    const before = computeAssetId(makeAssets({ 'a.png': '1', 'b.png': '2' }));
    const after = computeAssetId(makeAssets({ 'a.png': '2', 'b.png': '1' }));
    expect(after).not.toBe(before);
  });

  it('returns undefined for a missing directory', () => {
    expect(computeAssetId(path.join(os.tmpdir(), 'asset-version-missing-dir'))).toBeUndefined();
  });
});

describe('formatVersionFile', () => {
  it('writes a single line that the runtime can trim', () => {
    expect(formatVersionFile('0123456789abcdef')).toBe('0123456789abcdef\n');
  });

  it('uses a name that the packer will include at the romfs root', () => {
    expect(ROMFS_VERSION_FILE).toBe('version.txt');
  });
});
