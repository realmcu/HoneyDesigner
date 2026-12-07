import { locateComponentLine } from '../../services/hmlSourcePosition';

/**
 * 诊断定位：校验器不带行号，靠组件 id 在原文里反查。
 * 波浪线画错行比不画还糟，所以这层的边界要钉住。
 */

const DOC = [
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<hml>',
  '  <view>',
  '    <hg_view id="view_main" x="0" y="0">',
  '      <hg_label id="lbl_title" text="Hi" />',
  '      <hg_image id="img_bg" src="assets/nope.png" />',
  '    </hg_view>',
  '  </view>',
  '</hml>',
].join('\n');

describe('locateComponentLine', () => {
  it('finds the line of the tag that carries the id', () => {
    const located = locateComponentLine(DOC, 'lbl_title');

    expect(located).toMatchObject({ line: 4, startColumn: 6 });
  });

  it('returns the whole tag line as the range', () => {
    const located = locateComponentLine(DOC, 'img_bg');
    const lineText = DOC.split('\n')[located!.line];

    expect(lineText.trim().startsWith('<hg_image')).toBe(true);
    expect(located!.endColumn).toBe(lineText.length);
  });

  it('distinguishes components on adjacent lines', () => {
    expect(locateComponentLine(DOC, 'lbl_title')!.line).toBe(4);
    expect(locateComponentLine(DOC, 'img_bg')!.line).toBe(5);
  });

  it('returns undefined for an unknown id', () => {
    expect(locateComponentLine(DOC, 'nope')).toBeUndefined();
  });

  it('returns undefined for an empty id', () => {
    expect(locateComponentLine(DOC, '')).toBeUndefined();
  });

  it('does not confuse a prefix of another id', () => {
    const text = '<hml>\n  <hg_label id="btn" />\n  <hg_label id="btn_extra" />\n</hml>';
    // id="btn" 不会匹配到 id="btn_extra"：反查串带结尾引号
    expect(locateComponentLine(text, 'btn')!.line).toBe(1);
    expect(locateComponentLine(text, 'btn_extra')!.line).toBe(2);
  });

  it('works when the file has no trailing newline', () => {
    const text = '<hml>\n  <hg_label id="last" />';
    expect(locateComponentLine(text, 'last')).toMatchObject({ line: 1 });
  });
});
