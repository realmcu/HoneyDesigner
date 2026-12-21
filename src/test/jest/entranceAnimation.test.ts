/**
 * hg_view 页面入场动画：弹簧曲线、分组，以及 HoneyGUI / LVGL 生成代码的契约
 */
import { Component } from '../../hml/types';
import {
  EntranceOptions,
  ENTRANCE_DEFAULTS,
  groupEntrancePieces,
  planEntrance,
  readEntranceOptions,
  toFixedOffset,
} from '../../shared/entranceAnimation';
import { generateHoneyGuiViewEntrance, honeyGuiEntranceOffset } from '../../codegen/honeygui/components/ViewEntranceGenerator';
import { HoneyGuiCCodeGenerator } from '../../codegen/honeygui/HoneyGuiCCodeGenerator';
import { CallbackFileGenerator } from '../../codegen/honeygui/files/CallbackFileGenerator';
import { generateLvglEntranceHelpers, generateLvglEntranceRegistration } from '../../codegen/lvgl/LvglEntranceGenerator';
// index 先加载：ListGenerator 与 index 互相引用
import { ComponentGeneratorFactory } from '../../codegen/honeygui/components';
import { ListGenerator } from '../../codegen/honeygui/components/ListGenerator';

function makeComponent(id: string, type: string, x: number, y: number, width: number, height: number, extra: Partial<Component> = {}): Component {
  return {
    id,
    type: type as any,
    name: id,
    position: { x, y, width, height },
    style: {},
    data: {},
    visible: true,
    enabled: true,
    locked: false,
    zIndex: 0,
    ...extra,
  };
}

/** 通知页：两张卡片，每张卡片上有一个文字 */
function makeNotificationView(data: Record<string, any> = { entranceAnim: 'fromBottom' }) {
  const view = makeComponent('notify_view', 'hg_view', 0, 0, 410, 502, { data, children: ['card1', 'title1', 'card2', 'title2'] });
  const children = [
    makeComponent('card1', 'hg_rect', 20, 40, 370, 120, { parent: 'notify_view' }),
    makeComponent('title1', 'hg_label', 40, 60, 200, 30, { parent: 'notify_view' }),
    makeComponent('card2', 'hg_rect', 20, 180, 370, 120, { parent: 'notify_view' }),
    makeComponent('title2', 'hg_label', 40, 200, 200, 30, { parent: 'notify_view' }),
  ];
  const componentMap = new Map<string, Component>([view, ...children].map(c => [c.id, c]));
  return { view, componentMap };
}

const options = (direction: EntranceOptions['direction'], extra: Partial<EntranceOptions> = {}): EntranceOptions =>
  ({ direction, ...ENTRANCE_DEFAULTS, ...extra });

describe('readEntranceOptions', () => {
  it('returns null when the entrance is not enabled', () => {
    expect(readEntranceOptions(undefined)).toBeNull();
    expect(readEntranceOptions({})).toBeNull();
    expect(readEntranceOptions({ entranceAnim: 'none' })).toBeNull();
    expect(readEntranceOptions({ entranceAnim: 'sideways' })).toBeNull();
  });

  it('fills defaults and clamps out-of-range values', () => {
    expect(readEntranceOptions({ entranceAnim: 'fromLeft' })).toEqual(options('fromLeft'));
    const clamped = readEntranceOptions({ entranceAnim: 'fromTop', entranceDuration: 99999, entranceStagger: -5, entranceBounce: '150', entranceFade: 'false' });
    expect(clamped).toEqual({ direction: 'fromTop', duration: 3000, stagger: 0, bounce: 100, fade: false });
  });
});

describe('groupEntrancePieces', () => {
  const pieces = [
    { id: 'card2', x: 0, y: 200, width: 300, height: 100 },
    { id: 'text2', x: 10, y: 210, width: 100, height: 20 },
    { id: 'card1', x: 0, y: 0, width: 300, height: 100 },
    { id: 'icon1', x: 10, y: 10, width: 20, height: 20 },
  ];

  it('moves contained pieces with the card that contains them, top to bottom', () => {
    const groups = groupEntrancePieces(pieces, 'fromBottom').map(g => g.map(p => p.id));
    expect(groups).toEqual([['card1', 'icon1'], ['card2', 'text2']]);
  });

  it('starts from the bottom card when entering from the top', () => {
    const groups = groupEntrancePieces(pieces, 'fromTop').map(g => g[0].id);
    expect(groups).toEqual(['card2', 'card1']);
  });
});

describe('planEntrance', () => {
  const pieces = [
    { id: 'a', x: 20, y: 40, width: 370, height: 120 },
    { id: 'b', x: 20, y: 180, width: 370, height: 120 },
  ];

  const cases: Array<[EntranceOptions['direction'], 'dx' | 'dy', number]> = [
    ['fromBottom', 'dy', 1],
    ['fromTop', 'dy', -1],
    ['fromLeft', 'dx', -1],
    ['fromRight', 'dx', 1],
  ];
  for (const [direction, axis, sign] of cases) {
    it(`${direction} starts outside the chosen edge and settles at 0`, () => {
      const plan = planEntrance(410, 502, pieces, options(direction));
      for (const group of plan.groups) {
        expect(Math.sign(group[axis][0])).toBe(sign);
        expect(group.dx[group.dx.length - 1]).toBe(0);
        expect(group.dy[group.dy.length - 1]).toBe(0);
      }
    });
  }

  it('overshoots with bounce and does not without it', () => {
    const springy = planEntrance(410, 502, pieces, options('fromBottom', { bounce: 100 }));
    const stiff = planEntrance(410, 502, pieces, options('fromBottom', { bounce: 0 }));
    expect(Math.min(...springy.groups[0].dy)).toBeLessThan(-1);
    expect(Math.min(...stiff.groups[0].dy)).toBeGreaterThan(-1);
  });

  it('staggers groups and reports the total duration', () => {
    const plan = planEntrance(410, 502, pieces, options('fromBottom', { stagger: 100 }));
    expect(plan.groups.map(g => g.delay)).toEqual([0, 100]);
    const last = plan.groups[1];
    expect(plan.totalMs).toBeGreaterThanOrEqual(100 + Math.round((last.dx.length - 1) * 1000 / 60));
  });

  it('slows down when the duration grows', () => {
    const fast = planEntrance(410, 502, pieces, options('fromBottom', { duration: 400 }));
    const slow = planEntrance(410, 502, pieces, options('fromBottom', { duration: 1600 }));
    expect(slow.groups[0].dy.length).toBeGreaterThan(fast.groups[0].dy.length);
  });

  it('tilts and scales each card, then settles flat at full size', () => {
    const plan = planEntrance(410, 502, pieces, options('fromBottom'));
    for (const group of plan.groups) {
      expect(Math.abs(group.rot[0])).toBeGreaterThanOrEqual(3);
      expect(group.rot[group.rot.length - 1]).toBe(0);
      expect(group.scale[0]).toBeCloseTo(0.9);
      expect(group.scale[group.scale.length - 1]).toBe(1);
    }
    // 正对抛出点的卡片左右交替倾斜
    expect(Math.sign(plan.groups[0].rot[0])).not.toBe(Math.sign(plan.groups[1].rot[0]));
    const flat = planEntrance(410, 502, pieces, options('fromBottom', { bounce: 0 }));
    expect(flat.groups.every(g => g.rot.every(r => r === 0))).toBe(true);
  });

  it('bursts out of the middle of the page, nearest cards first', () => {
    const plan = planEntrance(480, 480, pieces, options('fromCenter'));
    const [top, bottom] = plan.groups;
    // 起点压在中心附近、缩到 0.42，落位时回到原位原大小
    for (const group of [top, bottom]) {
      expect(Math.hypot(group.cx + group.dx[0] - 240, group.cy + group.dy[0] - 240))
        .toBeLessThan(Math.hypot(group.cx - 240, group.cy - 240));
      expect(group.scale[0]).toBeCloseTo(0.42);
      expect(group.scale[group.scale.length - 1]).toBe(1);
    }
    expect(bottom.delay).toBeLessThan(top.delay);
    expect(Math.abs(top.rot[0])).toBeGreaterThanOrEqual(5);

    const calm = planEntrance(480, 480, pieces, options('fromCenter', { bounce: 0 }));
    expect(calm.groups.every(g => g.rot.every(r => r === 0))).toBe(true);
  });

  it('is deterministic', () => {
    expect(planEntrance(410, 502, pieces, options('fromRight'))).toEqual(planEntrance(410, 502, pieces, options('fromRight')));
  });

  it('stores offsets as 1/8 px fixed point within int16', () => {
    expect(toFixedOffset(1.5)).toBe(12);
    expect(toFixedOffset(1e6)).toBe(32767);
    expect(toFixedOffset(-1e6)).toBe(-32768);
  });
});

describe('entrance styles', () => {
  const pieces = [
    { id: 'left', x: 20, y: 40, width: 180, height: 120 },
    { id: 'right', x: 210, y: 40, width: 180, height: 120 },
  ];

  it('rise fades up in place without tilting or overshooting', () => {
    const plan = planEntrance(410, 502, pieces, options('rise'));
    for (const group of plan.groups) {
      expect(group.dx.every(d => d === 0)).toBe(true);
      expect(group.dy[0]).toBeGreaterThan(0);
      expect(Math.min(...group.dy)).toBeGreaterThanOrEqual(0);
      expect(group.rot.every(r => r === 0)).toBe(true);
      expect(group.scale.every(s => s === 1)).toBe(true);
      expect(group.dy[group.dy.length - 1]).toBe(0);
    }
    // 位移小、淡入慢一点
    expect(plan.fadeFrames).toBeGreaterThan(5);
  });

  it('pop scales up in place from the card centre', () => {
    const plan = planEntrance(410, 502, pieces, options('pop'));
    for (const group of plan.groups) {
      expect(group.dx.every(d => d === 0)).toBe(true);
      expect(group.dy.every(d => d === 0)).toBe(true);
      expect(group.scale[0]).toBeCloseTo(0.36);
      expect(Math.max(...group.scale)).toBeGreaterThan(1);
      expect(group.scale[group.scale.length - 1]).toBe(1);
    }
  });

  it('spin enters from the side each card is closest to', () => {
    const plan = planEntrance(410, 502, pieces, options('spin'));
    for (const group of plan.groups) {
      const fromLeft = group.cx < 205;
      expect(Math.sign(group.dx[0])).toBe(fromLeft ? -1 : 1);
      expect(Math.abs(group.rot[0])).toBeGreaterThanOrEqual(18);
      expect(group.dy.every(d => d === 0)).toBe(true);
      expect(group.dx[group.dx.length - 1]).toBe(0);
    }
  });

  it('cascade drops whole rows from above the page', () => {
    const rows = [
      { id: 'a', x: 20, y: 40, width: 170, height: 120 },
      { id: 'b', x: 220, y: 44, width: 170, height: 120 },
      { id: 'c', x: 20, y: 300, width: 170, height: 120 },
    ];
    const plan = planEntrance(410, 502, rows, options('cascade', { stagger: 100 }));
    expect(plan.groups.map(g => g.delay)).toEqual([0, 0, 100]);
    for (const group of plan.groups) {
      // 起点整张卡片在页面上方之外
      expect(group.dy[0]).toBeLessThan(-100);
      expect(group.dx.every(d => d === 0)).toBe(true);
      expect(group.dy[group.dy.length - 1]).toBe(0);
    }
  });
});

describe('HoneyGUI view entrance', () => {
  /** 跑完整的 HoneyGUI 生成器，取出某个页面的 switch_in 函数体 */
  function switchInOf(components: Component[], viewName: string): string {
    const generator = new HoneyGuiCCodeGenerator(components, { srcDir: '/tmp/src', designName: 'page' });
    const impl: string = (generator as any).generateUiImplementation('page');
    const from = impl.indexOf(`static void ${viewName}_switch_in(gui_view_t *view)`);
    return impl.slice(from, impl.indexOf('GUI_VIEW_INSTANCE', from));
  }
  const rootView = (view: Component): Component => ({ ...view, parent: null as any });

  it('emits nothing when the entrance is off', () => {
    const { view, componentMap } = makeNotificationView({});
    expect(generateHoneyGuiViewEntrance(view, componentMap)).toBeNull();
    const code = switchInOf([rootView(view), ...[...componentMap.values()].filter(c => c !== view)], 'notify_view');
    expect(code).not.toContain('gui_view_entrance');
    expect(code).toContain('card1 = gui_rect_create((gui_obj_t *)view, "card1", 20, 40,');
  });

  it('creates the container and one card per group, then puts the members inside', () => {
    const { view, componentMap } = makeNotificationView();
    const code = switchInOf([rootView(view), ...[...componentMap.values()].filter(c => c !== view)], 'notify_view');

    expect(code).toContain('gui_view_entrance_t *notify_view_entrance = gui_view_entrance_create(view, "notify_view_entrance", GUI_VIEW_ENTRANCE_FROM_BOTTOM);');
    // 容器对象名用变量名，不和组件重名（按名字查找组件时不会拿到容器）
    expect(code).toContain('gui_obj_t *notify_view_entrance_g0 = gui_view_entrance_group_create(notify_view_entrance, "notify_view_entrance_g0", 20, 40, 370, 120);');
    expect(code).toContain('gui_obj_t *notify_view_entrance_g1 = gui_view_entrance_group_create(notify_view_entrance, "notify_view_entrance_g1", 20, 180, 370, 120);');

    // 全是默认值：设计器默认值就是引擎默认值，不调用 set_options
    expect(code).not.toContain('gui_view_entrance_set_options');
    expect(code).not.toContain('GUI_VIEW_ENTRANCE_OPTIONS_DEFAULT');

    // 成员挂进卡片，坐标改成相对卡片左上角
    expect(code).toContain('card1 = gui_rect_create((gui_obj_t *)notify_view_entrance_g0, "card1", 0, 0, 370, 120,');
    expect(code).toContain('title1 = gui_text_create((gui_obj_t *)notify_view_entrance_g0, "title1", 20, 20, 200, 30);');
    expect(code).toContain('card2 = gui_rect_create((gui_obj_t *)notify_view_entrance_g1, "card2", 0, 0, 370, 120,');

    // 每张卡片在它第一个成员之前才建
    expect(code.indexOf('notify_view_entrance_g1 = gui_view_entrance_group_create')).toBeGreaterThan(code.indexOf('title1 = gui_text_create'));
    expect(code.indexOf('notify_view_entrance_g1 = gui_view_entrance_group_create')).toBeLessThan(code.indexOf('card2 = gui_rect_create'));

    // 不再内联逐帧实现
    expect(code).not.toContain('_entrance_obj_cb');
    expect(code).not.toContain('matrix_rotate');
  });

  it('keeps a full-page background below the cards', () => {
    const view = makeComponent('home', 'hg_view', 0, 0, 410, 502, { data: { entranceAnim: 'rise' }, children: ['bg', 'card'] });
    const bg = makeComponent('bg', 'hg_rect', 0, 0, 410, 502, { parent: 'home' });
    const card = makeComponent('card', 'hg_rect', 20, 40, 370, 120, { parent: 'home' });
    const code = switchInOf([rootView(view), bg, card], 'home');

    // 底色块不参与入场，仍然直接挂在页面下，而且先建（画在下面）
    expect(code).toContain('bg = gui_rect_create((gui_obj_t *)view, "bg", 0, 0, 410, 502,');
    expect(code.indexOf('bg = gui_rect_create')).toBeLessThan(code.indexOf('gui_view_entrance_create'));
    expect(code.indexOf('gui_view_entrance_create')).toBeLessThan(code.indexOf('card = gui_rect_create'));
  });

  it('follows the style, the tunables and the fade switch', () => {
    const fromLeft = makeNotificationView({ entranceAnim: 'fromLeft' });
    expect(generateHoneyGuiViewEntrance(fromLeft.view, fromLeft.componentMap)!.containerLines.join('\n'))
      .toContain('GUI_VIEW_ENTRANCE_FROM_LEFT');

    const cascade = makeNotificationView({ entranceAnim: 'cascade', entranceDuration: 500, entranceStagger: 30, entranceBounce: 0 });
    const setup = generateHoneyGuiViewEntrance(cascade.view, cascade.componentMap)!.containerLines.join('\n');
    expect(setup).toContain('GUI_VIEW_ENTRANCE_CASCADE');
    expect(setup).toContain('notify_view_entrance_options = GUI_VIEW_ENTRANCE_OPTIONS_DEFAULT;');
    expect(setup).toContain('duration_ms = 500;');
    expect(setup).toContain('stagger_ms = 30;');
    expect(setup).toContain('bounce = 0;');
    expect(setup).toContain('gui_view_entrance_set_options(notify_view_entrance, &notify_view_entrance_options);');
    // 只写改过的字段
    expect(setup).not.toContain('.fade =');

    // 只改一项时只写那一项
    const slow = makeNotificationView({ entranceAnim: 'pop', entranceDuration: 1200 });
    const slowSetup = generateHoneyGuiViewEntrance(slow.view, slow.componentMap)!.containerLines.join('\n');
    expect(slowSetup).toContain('duration_ms = 1200;');
    expect(slowSetup).not.toContain('stagger_ms');
    expect(slowSetup).not.toContain('bounce =');

    const noFade = makeNotificationView({ entranceAnim: 'rise', entranceFade: false });
    expect(generateHoneyGuiViewEntrance(noFade.view, noFade.componentMap)!.containerLines.join('\n'))
      .toContain('notify_view_entrance_options.fade = 0;');
  });

  it('treats a whole list as one card', () => {
    const view = makeComponent('feed', 'hg_view', 0, 0, 480, 320, { data: { entranceAnim: 'fromTop' }, children: ['list'] });
    const list = makeComponent('list', 'hg_list', 0, 0, 480, 320, { parent: 'feed', children: ['item0', 'item1'] });
    const items = [0, 1].map(i => makeComponent(`item${i}`, 'hg_list_item', 0, i * 90, 480, 85, { parent: 'list', data: { index: i } }));
    const componentMap = new Map<string, Component>([view, list, ...items].map(c => [c.id, c]));

    const entrance = generateHoneyGuiViewEntrance(view, componentMap)!;
    // 列表项滚进可视区才创建，没法挪进容器，整个列表当一张卡片
    expect([...entrance.groups.keys()]).toEqual(['list']);
    expect(entrance.groupLines.get('feed_entrance_g0')).toContain('gui_view_entrance_group_create(feed_entrance, "feed_entrance_g0", 0, 0, 480, 320);');

    // note_design 里不再挂入场钩子
    const note = new ListGenerator().generateNoteDesignCallback(list, { componentMap } as any, type => ComponentGeneratorFactory.getGenerator(type));
    expect(note).not.toContain('feed_entrance');
  });

  it('leaves out arc group members and 3D models', () => {
    const view = makeComponent('dial', 'hg_view', 0, 0, 410, 502, {
      data: { entranceAnim: 'pop' }, children: ['card', 'arc_a', 'arc_b', 'model'],
    });
    const card = makeComponent('card', 'hg_rect', 20, 40, 370, 120, { parent: 'dial' });
    const arcA = makeComponent('arc_a', 'hg_arc', 20, 200, 120, 120, { parent: 'dial', data: { arcGroup: 'g1' } });
    const arcB = makeComponent('arc_b', 'hg_arc', 20, 200, 120, 120, { parent: 'dial', data: { arcGroup: 'g1' } });
    const model = makeComponent('model', 'hg_3d', 200, 300, 150, 150, { parent: 'dial' });
    const componentMap = new Map<string, Component>([view, card, arcA, arcB, model].map(c => [c.id, c]));

    const entrance = generateHoneyGuiViewEntrance(view, componentMap)!;
    expect([...entrance.groups.keys()]).toEqual(['card']);
  });

  it('skips hidden children', () => {
    const { view, componentMap } = makeNotificationView();
    componentMap.set('card1', { ...componentMap.get('card1')!, visible: false });
    const entrance = generateHoneyGuiViewEntrance(view, componentMap)!;
    // 底板藏起来了，文字就自己当一张卡片
    expect(entrance.groups.has('card1')).toBe(false);
    expect(entrance.groups.get('title1')).toEqual({ handle: 'notify_view_entrance_g0', ox: 40, oy: 60 });
    expect(entrance.groups.has('card2')).toBe(true);
  });

  it('keeps same-size layers and hidden state overlays inside their card', () => {
    const view = makeComponent('panel', 'hg_view', 0, 0, 410, 502, {
      data: { entranceAnim: 'fromBottom' },
      children: ['bg', 'sel', 'glow', 'hit'],
    });
    const bg = makeComponent('bg', 'hg_rect', 20, 40, 200, 100, { parent: 'panel' });
    // 选中层：与底板同框、设计时隐藏、运行时由 C 代码切换显示
    const sel = makeComponent('sel', 'hg_rect', 20, 40, 200, 100, { parent: 'panel', visible: false });
    const glow = makeComponent('glow', 'hg_image', 20, 40, 200, 100, { parent: 'panel' });
    const hit = makeComponent('hit', 'hg_rect', 20, 40, 200, 100, { parent: 'panel', visible: false });
    const componentMap = new Map<string, Component>([view, bg, sel, glow, hit].map(c => [c.id, c]));

    const entrance = generateHoneyGuiViewEntrance(view, componentMap)!;
    expect([...entrance.groups.keys()]).toEqual(['bg', 'sel', 'glow', 'hit']);
    for (const id of ['sel', 'glow', 'hit']) {
      expect(entrance.groups.get(id)).toEqual({ handle: 'panel_entrance_g0', ox: 20, oy: 40 });
    }
  });

  it('warns when there are more cards than the engine animates', () => {
    const ids = Array.from({ length: 18 }, (_, i) => `tile${i}`);
    const view = makeComponent('grid', 'hg_view', 0, 0, 480, 960, { data: { entranceAnim: 'fromCenter' }, children: ids });
    const tiles = ids.map((id, i) => makeComponent(id, 'hg_rect', (i % 3) * 160, Math.floor(i / 3) * 160, 150, 150, { parent: 'grid' }));
    const componentMap = new Map<string, Component>([view, ...tiles].map(c => [c.id, c]));

    const entrance = generateHoneyGuiViewEntrance(view, componentMap)!;
    expect(entrance.overUnitLimit).toBe(true);
    expect(entrance.containerLines.join('\n')).toContain('Only the first 16 cards move');
  });

  it('shifts timer position actions of card members into card coordinates', () => {
    const { view, componentMap } = makeNotificationView();
    expect(honeyGuiEntranceOffset(componentMap.get('title1')!, componentMap)).toEqual({ ox: 20, oy: 40 });

    // 设计器里填的是页面坐标；成员挂在卡片下后，gui_obj_move 要换成卡片坐标
    const title1: any = {
      ...componentMap.get('title1')!,
      data: {
        timers: [{
          id: 't1', name: 'slide', enabled: true, mode: 'preset', interval: 20,
          segments: [{ duration: 300, actions: [{ type: 'position', fromX: 40, fromY: 60, toX: 140, toY: 60 }] }],
        }],
      },
    };
    componentMap.set('title1', title1);
    const callbacks = new CallbackFileGenerator([...componentMap.values()]);
    const impl: string = (callbacks as any).generatePresetTimerCallbackFromConfig(title1, title1.data.timers[0]);
    expect(impl).toContain('// Relative to its entrance card at (20, 40)');
    expect(impl).toContain('const int16_t x_origin = 20;');
    expect(impl).toContain('const int16_t y_origin = 20;');
    expect(impl).toContain('const int16_t x_target = 120;');

    // 不在卡片里的组件照旧
    expect(honeyGuiEntranceOffset(componentMap.get('title1')!, new Map([...componentMap].map(([k, v]) => [k, k === 'notify_view' ? { ...v, data: {} } : v])))).toBeNull();
  });
});

describe('LVGL view entrance', () => {
  it('drives translate and opa from lv_anim on screen load', () => {
    const { view, componentMap } = makeNotificationView({ entranceAnim: 'fromRight' });
    const helpers = generateLvglEntranceHelpers(view, componentMap);
    expect(helpers).toContain('static const uint16_t notify_view_entrance_durations[]');
    expect(helpers).toContain('lv_obj_set_style_translate_x(obj, v[0] / 8, 0);');
    expect(helpers).toContain('lv_obj_set_style_transform_rotation(obj, v[2], 0);');
    expect(helpers).toContain('lv_obj_set_style_transform_pivot_x(obj, notify_view_entrance_obj_pivot[i][0], 0);');
    expect(helpers).toContain('lv_anim_set_exec_cb(&a, notify_view_entrance_exec_cb);');
    expect(helpers).toContain('if (code == LV_EVENT_SCREEN_LOAD_START)');

    const registration = generateLvglEntranceRegistration(view, componentMap);
    expect(registration).toContain('lv_obj_add_event_cb(notify_view, notify_view_entrance_event_cb, LV_EVENT_SCREEN_LOADED, NULL);');
    expect(registration).toContain('if (lv_screen_active() == notify_view)');
  });

  it('emits nothing when the entrance is off', () => {
    const { view, componentMap } = makeNotificationView({});
    expect(generateLvglEntranceHelpers(view, componentMap)).toBe('');
    expect(generateLvglEntranceRegistration(view, componentMap)).toBe('');
  });
});
