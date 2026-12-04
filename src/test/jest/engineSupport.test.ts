import * as fs from 'fs';
import * as path from 'path';
import { COMPONENT_ENGINE_SUPPORT } from '../../codegen/engineSupport';

/**
 * COMPONENT_ENGINE_SUPPORT 与 HML-Spec 的引擎标记必须一致。
 *
 * 这两处是同一份事实的两个副本：spec 是给 AI 读的规范，engineSupport 是
 * 代码生成前校验与 validate-hml 运行时判定的数据源。改了一边忘另一边，
 * 表现是「规范说不支持、校验器却放过」或者反过来——都不会自己报出来。
 * 这条测试把两边绑住。
 */

const SPEC_PATH = path.join(
  __dirname,
  '../../../vibe-designer/skills/honeygui-designer/references/hml-spec.md',
);

/** `### 6.1 \`hg_view\` — View Container` */
const HEADING = /^###\s+[\d.]+\s+`([a-z_0-9]+)`/;
/** `<!-- engine: honeygui=ready lvgl=unsupported -->` */
const ENGINE_MARKER = /<!--\s*engine:\s*([^>]*?)\s*-->/;

interface SpecEntry {
  type: string;
  honeygui: string;
  lvgl: string;
}

/** 解析 spec：每个组件小节标题后紧跟一行引擎标记 */
function parseSpec(text: string): SpecEntry[] {
  const entries: SpecEntry[] = [];
  let pendingType: string | undefined;

  for (const line of text.split('\n')) {
    const heading = HEADING.exec(line.trim());
    if (heading) {
      pendingType = heading[1];
      continue;
    }
    const marker = ENGINE_MARKER.exec(line);
    if (marker && pendingType) {
      const states: Record<string, string> = {};
      for (const pair of marker[1].split(/\s+/)) {
        const [engine, state] = pair.split('=');
        if (engine && state) {
          states[engine] = state;
        }
      }
      if (states.honeygui && states.lvgl) {
        entries.push({ type: pendingType, honeygui: states.honeygui, lvgl: states.lvgl });
      }
      pendingType = undefined;
    }
  }

  return entries;
}

describe('COMPONENT_ENGINE_SUPPORT matches HML-Spec engine markers', () => {
  const entries = parseSpec(fs.readFileSync(SPEC_PATH, 'utf-8'));

  it('finds engine markers in the spec (parser sanity check)', () => {
    expect(entries.length).toBeGreaterThan(10);
    expect(entries.some(entry => entry.type === 'hg_view')).toBe(true);
  });

  for (const engine of ['honeygui', 'lvgl'] as const) {
    it(`marks the same ${engine} components unsupported as the spec`, () => {
      const fromSpec = new Set(
        entries.filter(entry => entry[engine] === 'unsupported').map(entry => entry.type),
      );
      const fromCode = new Set(COMPONENT_ENGINE_SUPPORT[engine]);

      expect([...fromCode].sort()).toEqual([...fromSpec].sort());
    });
  }
});
