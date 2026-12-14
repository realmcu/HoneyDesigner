/**
 * 选区快照契约。
 *
 * 外部 AI 靠这份数据知道用户「此刻选的是哪个控件、在哪」。三条必须成立的行为：
 * - 单选 / 多选 / 空选区都能表达，空选区不会退化成 null
 * - 页面（最外层 hg_view）从 parent 链推出来，而不是猜文件名
 * - 位置取内存态：拖动后没保存的新坐标原样返回
 */
import { Component } from '../../webview/types';
import { buildRawSelectionSnapshot, SelectionSourceState } from '../../webview/utils/selectionSnapshot';

function comp(overrides: Partial<Component> & Pick<Component, 'id' | 'type'>): Component {
  return {
    name: overrides.id,
    position: { x: 0, y: 0, width: 100, height: 100 },
    style: {},
    data: {},
    visible: true,
    enabled: true,
    locked: false,
    zIndex: 0,
    parent: null,
    children: [],
    ...overrides,
  } as unknown as Component;
}

const MAIN_VIEW = comp({
  id: 'view_main',
  type: 'hg_view',
  data: { entry: true },
  position: { x: 0, y: 0, width: 454, height: 454 },
});
const SETTINGS_VIEW = comp({
  id: 'view_settings',
  type: 'hg_view',
  data: { entry: false },
  position: { x: 0, y: 0, width: 454, height: 454 },
});
const CARD = comp({ id: 'card_ring', type: 'hg_window', parent: 'view_main' });
const RING = comp({
  id: 'ring_hr',
  type: 'hg_arc',
  parent: 'card_ring',
  name: '心率圆环',
  position: { x: 12, y: 40, width: 92, height: 92 },
});
const LABEL = comp({ id: 'lb_hr', type: 'hg_label', parent: 'view_settings' });

const COMPONENTS = [MAIN_VIEW, SETTINGS_VIEW, CARD, RING, LABEL];

function state(overrides: Partial<SelectionSourceState> = {}): SelectionSourceState {
  return {
    components: COMPONENTS,
    selectedComponent: null,
    selectedComponents: [],
    currentFilePath: '/project/ui/main.hml',
    isDirty: false,
    docRevision: 7,
    ...overrides,
  };
}

describe('buildRawSelectionSnapshot', () => {
  it('单选时给出控件详情，并回推所在页面', () => {
    const snapshot = buildRawSelectionSnapshot(state({ selectedComponents: ['ring_hr'] }));

    expect(snapshot.selection.ids).toEqual(['ring_hr']);
    expect(snapshot.selection.components).toEqual([
      {
        id: 'ring_hr',
        name: '心率圆环',
        type: 'hg_arc',
        parent: 'card_ring',
        position: { x: 12, y: 40, width: 92, height: 92 },
      },
    ]);
    // 最外层 hg_view 是 view_main，中间隔了一层 hg_window
    expect(snapshot.page).toEqual({ viewId: 'view_main', entry: true });
  });

  it('多选时按选中顺序返回，页面取第一个选中控件所在的那个', () => {
    // 真实 store 里多选时 selectedComponent 指向第一个（setSelectedComponents 的行为）
    const snapshot = buildRawSelectionSnapshot(state({
      selectedComponent: 'lb_hr',
      selectedComponents: ['lb_hr', 'ring_hr'],
    }));

    expect(snapshot.selection.ids).toEqual(['lb_hr', 'ring_hr']);
    expect(snapshot.selection.components.map(c => c.id)).toEqual(['lb_hr', 'ring_hr']);
    expect(snapshot.page.viewId).toBe('view_settings');
  });

  it('打开文件恢复视图状态时只写了主选中，也要读得到（实测回归）', () => {
    // useHostMessages 的 loadHml 分支只恢复 selectedComponent，多选列表仍为空；
    // 界面上属性面板和画布高亮都显示着这个控件
    const snapshot = buildRawSelectionSnapshot(state({
      selectedComponent: 'ring_hr',
      selectedComponents: [],
    }));

    expect(snapshot.selection.ids).toEqual(['ring_hr']);
    expect(snapshot.page.viewId).toBe('view_main');
  });

  it('主选中与多选列表合并去重，主选中排第一', () => {
    const snapshot = buildRawSelectionSnapshot(state({
      selectedComponent: 'ring_hr',
      selectedComponents: ['lb_hr', 'ring_hr'],
    }));

    expect(snapshot.selection.ids).toEqual(['ring_hr', 'lb_hr']);
  });

  it('空选区返回空数组，页面退回入口 view', () => {
    const snapshot = buildRawSelectionSnapshot(state());

    expect(snapshot.selection).toEqual({ ids: [], components: [] });
    expect(snapshot.page).toEqual({ viewId: 'view_main', entry: true });
  });

  it('选中已删除的控件时跳过，不返回幽灵条目', () => {
    const snapshot = buildRawSelectionSnapshot(state({ selectedComponents: ['gone', 'ring_hr'] }));

    expect(snapshot.selection.ids).toEqual(['ring_hr']);
    expect(snapshot.selection.components).toHaveLength(1);
  });

  it('拖动未保存的新坐标和脏标记原样透出', () => {
    const dragged = comp({
      ...RING,
      position: { x: 12, y: 36, width: 92, height: 92 },
    } as Partial<Component> & Pick<Component, 'id' | 'type'>);
    const snapshot = buildRawSelectionSnapshot(state({
      components: [MAIN_VIEW, dragged],
      selectedComponents: ['ring_hr'],
      isDirty: true,
      docRevision: 9,
    }));

    expect(snapshot.selection.components[0].position.y).toBe(36);
    expect(snapshot.dirty).toBe(true);
    expect(snapshot.revision).toBe(9);
  });
});
