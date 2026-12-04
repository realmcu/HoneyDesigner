/**
 * 组件几何：绝对坐标累加与矩形关系判定（纯函数，扩展宿主与 webview 共用）。
 *
 * 设计器画布、AI 上下文打包和 HML 校验都需要「组件在画布上的绝对矩形」。
 * 原先画布（webview/utils/componentUtils）与 AI 上下文（designer/aiContextBundle）
 * 各有一份等价实现，第三处再抄一遍就会分叉，所以收敛到这里。
 */
import type { Component } from '../hml/types';

export interface AbsoluteRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** 递归叠加父容器偏移得到绝对矩形。父链断开或成环时按已累加的值返回。 */
export function absoluteRectOf(components: Component[], comp: Component): AbsoluteRect {
  let x = comp.position?.x ?? 0;
  let y = comp.position?.y ?? 0;

  const visited = new Set<string>([comp.id]);
  let parentId = comp.parent;
  while (parentId) {
    if (visited.has(parentId)) {
      break;
    }
    visited.add(parentId);
    const parent = components.find(c => c.id === parentId);
    if (!parent) {
      break;
    }
    x += parent.position?.x ?? 0;
    y += parent.position?.y ?? 0;
    parentId = parent.parent;
  }

  return {
    x,
    y,
    width: comp.position?.width ?? 0,
    height: comp.position?.height ?? 0,
  };
}

/** inner 是否完全落在 outer 内（允许 tolerance 像素的贴边误差） */
export function rectContains(outer: AbsoluteRect, inner: AbsoluteRect, tolerance = 0): boolean {
  return inner.x >= outer.x - tolerance
    && inner.y >= outer.y - tolerance
    && inner.x + inner.width <= outer.x + outer.width + tolerance
    && inner.y + inner.height <= outer.y + outer.height + tolerance;
}

/** 两个矩形的相交面积 */
export function rectIntersectionArea(a: AbsoluteRect, b: AbsoluteRect): number {
  const width = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const height = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return width > 0 && height > 0 ? width * height : 0;
}
