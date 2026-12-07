import { isRepairableWarning } from '../../shared/repairableWarnings';

/**
 * 只有「模型确实写错了」的警告才回喂重试。
 *
 * 布局警告需要人判断是不是有意的：让模型去「修」一个刻意叠放的设计，
 * 它会把画面改坏，而它自己判断不了。
 */

describe('isRepairableWarning', () => {
  it('treats a misspelled attribute as repairable', () => {
    expect(isRepairableWarning(
      "unknown attribute 'fontSiz' (did you mean 'fontSize'?) — unknown attributes are ignored at runtime, so this setting has no effect",
    )).toBe(true);
  });

  it('treats the w/h shorthand as repairable', () => {
    expect(isRepairableWarning(
      "unknown attribute 'w' (use 'width' instead) — the parser ignores 'w', so the size silently falls back to the default",
    )).toBe(true);
  });

  it('treats a text component without a font as repairable', () => {
    expect(isRepairableWarning(
      'text component has no fontFile — the generated code skips font setup and the text renders with the runtime default font',
    )).toBe(true);
  });

  it('leaves layout findings to the user', () => {
    expect(isRepairableWarning(
      'touch target is 20×20px, smaller than 32×32 — hard to hit reliably on a small screen',
    )).toBe(false);
    expect(isRepairableWarning(
      'clickable component extends outside "view_main" (60px past the right edge) — the part outside cannot be tapped',
    )).toBe(false);
    expect(isRepairableWarning(
      '"rect_under" is completely covered by "rect_over", which is painted on top and is also clickable',
    )).toBe(false);
  });
});
