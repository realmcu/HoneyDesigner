/**
 * 写盘冲突判定。
 *
 * 设计器和外部 AI 会写同一份 HML。规则只有一条：磁盘内容还是本面板上次读写的那一份，
 * 才允许覆盖；否则停下来让用户决定。判不准的两个方向都危险——误判成冲突会让正常保存
 * 老是弹框，漏判会静默抹掉对方的改动。
 */
import * as path from 'path';
import {
  decideWrite,
  buildConflictCopyPath,
  conflictTimestamp,
} from '../../designer/writeConflict';

/** 简单可读的假 hash，避免测试依赖 sha1 */
const hash = (text: string) => `h:${text}`;

const decide = (diskContent: string | undefined, baselineHash: string | undefined, content: string) =>
  decideWrite({ diskContent, baselineHash, contentHash: hash(content), hash }).kind;

describe('decideWrite', () => {
  it('文件不存在：直接写', () => {
    expect(decide(undefined, undefined, 'A')).toBe('write');
  });

  it('磁盘已经是这份内容：不用写', () => {
    expect(decide('A', 'h:A', 'A')).toBe('unchanged');
    // 没有 baseline 时也一样：内容相同就没有写盘的必要
    expect(decide('A', undefined, 'A')).toBe('unchanged');
  });

  it('磁盘还是本面板已知的那一份：可以写', () => {
    expect(decide('A', 'h:A', 'B')).toBe('write');
  });

  it('磁盘被外部改过：判冲突，不许覆盖', () => {
    // 本面板以为磁盘是 A，实际是 AI 写的 C
    expect(decide('C', 'h:A', 'B')).toBe('conflict');
  });

  it('没有 baseline 时按可写处理（第一次保存不该弹冲突）', () => {
    expect(decide('C', undefined, 'B')).toBe('write');
  });
});

describe('conflictTimestamp', () => {
  it('生成可排序的时间标签', () => {
    expect(conflictTimestamp(new Date(2026, 11, 14, 18, 30, 5))).toBe('20261214-183005');
    expect(conflictTimestamp(new Date(2026, 0, 2, 3, 4, 5))).toBe('20260102-030405');
  });
});

describe('buildConflictCopyPath', () => {
  const at = new Date(2026, 11, 14, 18, 30, 5);

  it('有工程根时放进 .honeygui/conflicts（ui/ 下的 .hml 会被当成设计文件扫走）', () => {
    const copy = buildConflictCopyPath('/proj/ui/main.hml', '/proj', at);
    expect(copy).toBe(path.join('/proj', '.honeygui', 'conflicts', 'main-20261214-183005.hml'));
  });

  it('没有工程根时退回同目录，扩展名不含 .hml', () => {
    const copy = buildConflictCopyPath('/proj/ui/main.hml', undefined, at);
    expect(copy).not.toMatch(/\.hml$/);
    expect(copy).toContain('main.conflict-20261214-183005');
  });

  it('同一秒内重复冲突时加序号，不覆盖已有副本', () => {
    const first = path.join('/proj', '.honeygui', 'conflicts', 'main-20261214-183005.hml');
    const copy = buildConflictCopyPath('/proj/ui/main.hml', '/proj', at, p => p === first);
    expect(copy).toBe(path.join('/proj', '.honeygui', 'conflicts', 'main-20261214-183005-2.hml'));
  });
});
