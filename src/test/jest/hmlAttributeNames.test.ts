import * as fs from 'fs';
import * as path from 'path';
import { HML_ATTRIBUTE_NAMES } from '../../shared/hmlAttributeNames';

/**
 * src/shared/hmlAttributeNames.ts 必须与 HML 规范同步。
 *
 * 属性清单是生成出来的（scripts/build-hml-attributes.js），规范改了而没重新生成时，
 * 校验器会拿旧的属性表做拼写判定——表现是「规范里有的属性被判成不认识」。这条测试
 * 让漂移在 CI 里失败，而不是等用户遇到误报。
 */

const SPEC_PATH = path.join(
  __dirname,
  '../../../vibe-designer/skills/honeygui-designer/references/hml-spec.md',
);

/** 与 scripts/build-hml-attributes.js 保持一致：表格首格 = 一个反引号标识符 */
const TABLE_NAME = /^\|\s*`([A-Za-z_][A-Za-z0-9_]*)`\s*\|/;
/** 只有「属性/事件 → 取值」的表才收，枚举取值表、组件矩阵表不算 */
const ATTRIBUTE_TABLE_HEADER = /^\|\s*(Attribute|Event)\s*\|/;
const TABLE_SEPARATOR = /^\|[\s:|-]+\|$/;

/** 脚本里的 EXTRAS：规范没有单列成行、但设计器确实认的属性 */
const EXTRAS = [
  'timers',
  'events',
  'sharedTag',
  'characterSets',
  'clickCallback',
  'visible',
  'enabled',
];

function attributeNamesFromSpec(markdown: string): string[] {
  const names = new Set(EXTRAS);
  let inAttributeTable = false;
  for (const line of markdown.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('|')) {
      inAttributeTable = false;
      continue;
    }
    if (ATTRIBUTE_TABLE_HEADER.test(trimmed)) {
      inAttributeTable = true;
      continue;
    }
    if (TABLE_SEPARATOR.test(trimmed)) {
      continue;
    }
    const match = TABLE_NAME.exec(trimmed);
    if (match && inAttributeTable) {
      names.add(match[1]);
    }
  }
  return [...names].sort();
}

describe('HML_ATTRIBUTE_NAMES matches HML-Spec', () => {
  const expected = attributeNamesFromSpec(fs.readFileSync(SPEC_PATH, 'utf-8'));

  it('parses a plausible number of attributes (parser sanity check)', () => {
    expect(expected.length).toBeGreaterThan(50);
    expect(expected).toContain('fontSize');
    expect(expected).toContain('onClick');
  });

  it('has no attribute missing from the generated list', () => {
    const generated = new Set(HML_ATTRIBUTE_NAMES);
    const missing = expected.filter(name => !generated.has(name));
    // 提示：规范新增了属性，运行 node scripts/build-hml-attributes.js 重新生成
    expect(missing).toEqual([]);
  });

  it('has no attribute that the spec does not define', () => {
    const fromSpec = new Set(expected);
    const extra = HML_ATTRIBUTE_NAMES.filter(name => !fromSpec.has(name));
    expect(extra).toEqual([]);
  });
});
