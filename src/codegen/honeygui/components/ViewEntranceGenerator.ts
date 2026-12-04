/**
 * hg_view 页面入场动画（entranceAnim）的 HoneyGUI 代码
 *
 * 直接用引擎的 gui_view_entrance 接口，不再内联一套逐帧动画实现：
 * - 每张「卡片」是 gui_view_entrance_group_create() 建出来的容器，容器框取卡片的包围盒，
 *   旋转、缩放绕框中心。
 * - 卡片里的控件建在容器下面，坐标要改成相对容器左上角；父对象和坐标偏移由
 *   HoneyGuiCCodeGenerator 按这里返回的 groups 表处理。
 * - 入场容器和每张卡片都是「用到时才建」：在第一个成员之前插入创建代码，
 *   这样不参与入场的底图、底色块仍然按原来的层叠顺序画在卡片下面。
 * - 风格、时长、间隔、弹性、淡入换成 gui_view_entrance_options_t 交给引擎，
 *   切页过渡结束时引擎自己开跑，落位后不需要还原任何回调。
 *
 * 引擎的限制：
 * - 列表整体作为一张卡片：列表项是滚到可视区时才在 note_design 里创建的，没法挪进容器。
 * - 最多 GUI_VIEW_ENTRANCE_MAX_UNITS（默认 16）张卡片会动，多出来的直接显示。
 * 常驻内存的页面再次进入不会重建，入场动画只在第一次创建时播放。
 */
import { Component } from '../../../hml/types';
import {
  ENTRANCE_DEFAULTS,
  EntranceDirection,
  entranceCollectRulesFor,
  isHoneyGuiEntranceExcluded,
} from '../../../shared/entranceAnimation';
import { cLiteral } from '../../cLiteral';
import {
  ViewEntrance,
  computeViewEntrance,
  entrancePrefix,
} from '../../entranceCodegen';

/** 引擎默认会动的卡片数（GUI_VIEW_ENTRANCE_MAX_UNITS） */
export const HONEYGUI_ENTRANCE_MAX_UNITS = 16;

/** 卡片容器 */
export interface EntranceGroupBox {
  /** 容器 C 变量名，也是对象名（不能和组件重名，否则按名字查找会拿到容器） */
  handle: string;
  /** 容器框，相对页面左上角 */
  x: number;
  y: number;
  w: number;
  h: number;
}

/** 子组件所在的卡片容器 */
export interface EntranceGroupRef {
  /** 容器 C 变量名 */
  handle: string;
  /** 容器原点相对页面左上角的偏移，子组件坐标要减掉它 */
  ox: number;
  oy: number;
}

const ENTRANCE_STYLE_ENUM: Record<EntranceDirection, string> = {
  fromBottom: 'GUI_VIEW_ENTRANCE_FROM_BOTTOM',
  fromTop: 'GUI_VIEW_ENTRANCE_FROM_TOP',
  fromLeft: 'GUI_VIEW_ENTRANCE_FROM_LEFT',
  fromRight: 'GUI_VIEW_ENTRANCE_FROM_RIGHT',
  fromCenter: 'GUI_VIEW_ENTRANCE_FROM_CENTER',
  rise: 'GUI_VIEW_ENTRANCE_RISE',
  pop: 'GUI_VIEW_ENTRANCE_POP',
  spin: 'GUI_VIEW_ENTRANCE_SPIN',
  cascade: 'GUI_VIEW_ENTRANCE_CASCADE',
};

/** 按下反馈等改写 obj_cb 的功能用：没有全局句柄的组件碰不到 */
export const isUnsupportedChild = isHoneyGuiEntranceExcluded;

export interface HoneyGuiViewEntrance {
  /** 组件 id → 所在卡片容器 */
  groups: Map<string, EntranceGroupRef>;
  /** 入场容器的创建和参数设置，每行不带缩进；在第一个成员之前插入 */
  containerLines: string[];
  /** 卡片容器 C 变量名 → 创建语句（不带缩进）；在该卡片第一个成员之前插入 */
  groupLines: Map<string, string>;
  /** 卡片数超过引擎上限时为 true */
  overUnitLimit: boolean;
}

export function computeHoneyGuiViewEntrance(view: Component, componentMap: Map<string, Component>): ViewEntrance | null {
  return computeViewEntrance(view, componentMap, entranceCollectRulesFor<Component>('honeygui'));
}

const num = (value: unknown) => Number(value) || 0;

/** 每张卡片的容器框：组内成员的包围盒（成员都落在底板里，所以就是底板本身） */
export function entranceGroupBoxes(prefix: string, entrance: ViewEntrance): EntranceGroupBox[] {
  return entrance.plan.groups.map((_, g) => {
    let x = Infinity;
    let y = Infinity;
    let right = -Infinity;
    let bottom = -Infinity;
    for (const member of entrance.members) {
      if (member.group !== g) {
        continue;
      }
      const mx = num(member.component.position?.x);
      const my = num(member.component.position?.y);
      x = Math.min(x, mx);
      y = Math.min(y, my);
      right = Math.max(right, mx + num(member.component.position?.width));
      bottom = Math.max(bottom, my + num(member.component.position?.height));
    }
    const boxX = Number.isFinite(x) ? Math.round(x) : 0;
    const boxY = Number.isFinite(y) ? Math.round(y) : 0;
    return {
      handle: `${prefix}_g${g}`,
      x: boxX,
      y: boxY,
      w: Number.isFinite(right) ? Math.round(right) - boxX : 0,
      h: Number.isFinite(bottom) ? Math.round(bottom) - boxY : 0,
    };
  });
}

/**
 * 页面入场动画的生成数据；页面没开入场动画或没有可动的组件时返回 null。
 */
export function generateHoneyGuiViewEntrance(
  view: Component,
  componentMap: Map<string, Component>,
): HoneyGuiViewEntrance | null {
  const entrance = computeHoneyGuiViewEntrance(view, componentMap);
  if (!entrance) {
    return null;
  }

  const p = entrancePrefix(view.name || view.id);
  const boxes = entranceGroupBoxes(p, entrance);
  const { options } = entrance;
  const overUnitLimit = boxes.length > HONEYGUI_ENTRANCE_MAX_UNITS;

  const containerLines = [
    `// Page entrance animation: ${options.direction}, ${boxes.length} card(s)`,
  ];
  if (overUnitLimit) {
    containerLines.push(`// Only the first ${HONEYGUI_ENTRANCE_MAX_UNITS} cards move unless GUI_VIEW_ENTRANCE_MAX_UNITS is raised`);
  }
  containerLines.push(
    `gui_view_entrance_t *${p} = gui_view_entrance_create(view, ${cLiteral(p)}, ${ENTRANCE_STYLE_ENUM[options.direction]});`,
  );
  // 设计器默认值就是引擎默认值：只写改过的字段，全是默认值时不调用 set_options
  const overrides: string[] = [];
  if (Math.round(options.duration) !== ENTRANCE_DEFAULTS.duration) {
    overrides.push(`${p}_options.duration_ms = ${Math.round(options.duration)};`);
  }
  if (Math.round(options.stagger) !== ENTRANCE_DEFAULTS.stagger) {
    overrides.push(`${p}_options.stagger_ms = ${Math.round(options.stagger)};`);
  }
  if (Math.round(options.bounce) !== ENTRANCE_DEFAULTS.bounce) {
    overrides.push(`${p}_options.bounce = ${Math.round(options.bounce)};`);
  }
  if (options.fade !== ENTRANCE_DEFAULTS.fade) {
    overrides.push(`${p}_options.fade = ${options.fade ? 1 : 0};`);
  }
  if (overrides.length > 0) {
    containerLines.push(
      `gui_view_entrance_options_t ${p}_options = GUI_VIEW_ENTRANCE_OPTIONS_DEFAULT;`,
      ...overrides,
      `gui_view_entrance_set_options(${p}, &${p}_options);`,
    );
  }

  const groupLines = new Map<string, string>();
  boxes.forEach(box => {
    groupLines.set(
      box.handle,
      `gui_obj_t *${box.handle} = gui_view_entrance_group_create(${p}, ${cLiteral(box.handle)}, ${box.x}, ${box.y}, ${box.w}, ${box.h});`,
    );
  });

  const groups = new Map<string, EntranceGroupRef>();
  boxes.forEach((box, g) => {
    entrance.members
      .filter(member => member.group === g)
      .forEach(member => groups.set(member.component.id, { handle: box.handle, ox: box.x, oy: box.y }));
  });

  return { groups, containerLines, groupLines, overUnitLimit };
}

/**
 * 组件在入场卡片里时，它的坐标相对卡片容器；返回要从页面坐标里减掉的偏移。
 * 定时器的位置动作这类按页面坐标写死的代码要用它换算。
 */
export function honeyGuiEntranceOffset(component: Component, componentMap: Map<string, Component>): { ox: number; oy: number } | null {
  const view = component.parent ? componentMap.get(component.parent) : undefined;
  if (!view || view.type !== 'hg_view') {
    return null;
  }
  const group = generateHoneyGuiViewEntrance(view, componentMap)?.groups.get(component.id);
  return group ? { ox: group.ox, oy: group.oy } : null;
}
