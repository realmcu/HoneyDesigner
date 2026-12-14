/**
 * 画布「点空白处取消选中」的判定。
 *
 * 空白处的按下同时承担长按框选和平移画布，所以只有「原地短按」才取消选中。
 */
import { isBlankClick, BLANK_CLICK_MOVE_TOLERANCE } from '../../webview/utils/blankClick';

const press = { clientX: 200, clientY: 300 };

describe('isBlankClick', () => {
  it('空白处原地短按：取消选中', () => {
    expect(isBlankClick(press, { clientX: 200, clientY: 300, boxSelected: false })).toBe(true);
  });

  it('手抖在阈值内仍算点击', () => {
    const jitter = BLANK_CLICK_MOVE_TOLERANCE;
    expect(isBlankClick(press, { clientX: 200 + jitter, clientY: 300 - jitter, boxSelected: false })).toBe(true);
  });

  it('拖动超过阈值（平移视图）不清空选区', () => {
    expect(isBlankClick(press, { clientX: 260, clientY: 300, boxSelected: false })).toBe(false);
  });

  it('长按进入框选后松开不清空——框选自己决定选区', () => {
    expect(isBlankClick(press, { clientX: 200, clientY: 300, boxSelected: true })).toBe(false);
  });

  it('按下时不在空白处（点在控件上 / 平移按键）不清空', () => {
    expect(isBlankClick(null, { clientX: 200, clientY: 300, boxSelected: false })).toBe(false);
  });
});
