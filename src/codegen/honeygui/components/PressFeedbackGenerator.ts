/**
 * 按下反馈（组件属性 pressEffect）的 HoneyGUI 页面代码
 *
 * 开关在组件上：给某个图标、形状单独打开，按住它就放大淡出（pop）或轻微按下（press），
 * 抬起还原。实现在工程共用的运行时里（generated/auto_generated_bindings.c 的 hg_press_attach，
 * 见 files/PressFeedbackRuntimeGenerator.ts），页面里每个组件只有一行挂接。
 *
 * 按下时要一起提到最上层的组件（压在它上面的文字、角标）写成一张 static 句柄表传进去。
 * 入场动画交给引擎的 gui_view_entrance，不改写 obj_cb，所以这里是唯一包装回调的一方。
 * 列表项里的组件在 note_design 里才创建，创建时没有全局句柄，这里不处理。
 */
import { Component } from '../../../hml/types';
import {
  PressFeedbackOptions,
  collectPressTargets,
  readPressFeedback,
} from '../../../shared/pressFeedback';
import { pressModeMacro } from '../files/PressFeedbackRuntimeGenerator';
import { isUnsupportedChild } from './ViewEntranceGenerator';

export interface HoneyGuiPressFeedbackCode {
  /** switch_in 里、子组件建完之后的挂接代码（已缩进到函数体内） */
  setup: string;
}

export function computeHoneyGuiPressFeedback(
  view: Component,
  componentMap: Map<string, Component>,
): Array<{ id: string; raise: string[]; options: PressFeedbackOptions }> | null {
  const targets = collectPressTargets(view, componentMap.values(), {
    skip: isUnsupportedChild,
    skipInsideListItems: true,
  }).map(t => ({
    id: t.component.id,
    // 第一个是组件自己，运行时会自己放进去；引擎不支持的组件没有句柄，别塞进表里
    raise: t.raise.slice(1).filter(id => {
      const member = componentMap.get(id);
      return member !== undefined && !isUnsupportedChild(member);
    }),
    options: readPressFeedback(t.component.data)!,
  }));
  return targets.length > 0 ? targets : null;
}

export function generateHoneyGuiPressFeedback(
  view: Component,
  componentMap: Map<string, Component>,
  indentStr: string,
): HoneyGuiPressFeedbackCode | null {
  const targets = computeHoneyGuiPressFeedback(view, componentMap);
  if (!targets) {
    return null;
  }
  const i1 = indentStr + '    ';
  let setup = `\n${i1}// Press feedback\n`;
  for (const target of targets) {
    const mode = pressModeMacro(target.options.mode);
    const ref = `GUI_BASE(${target.id})`;
    if (target.raise.length === 0) {
      setup += `${i1}hg_press_attach(${ref}, ${mode}, NULL, 0);\n`;
      continue;
    }
    // 压在它上面的组件，按下时一起提到最上层（运行时会拷一份，局部数组即可）
    setup += `${i1}{\n`;
    setup += `${i1}    gui_obj_t *const raise[] = { ${target.raise.map(id => `GUI_BASE(${id})`).join(', ')} };\n`;
    setup += `${i1}    hg_press_attach(${ref}, ${mode}, raise, ${target.raise.length});\n`;
    setup += `${i1}}\n`;
  }
  return { setup };
}
