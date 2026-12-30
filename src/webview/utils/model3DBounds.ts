/**
 * 3D 控件在组件本地坐标系中的可见模型包围框。
 *
 * WebGL 画布只覆盖组件布局矩形，模型则被相机投影到画布内部的任意位置。
 * 这里由实际渲染器发布投影结果，选中框和移动手柄据此绘制，不再误用整个视口矩形。
 */
export interface Model3DBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type Model3DBoundsSnapshot = ReadonlyMap<string, Model3DBounds>;

const boundsByComponentId = new Map<string, Model3DBounds>();
const listeners = new Set<() => void>();
let snapshot: Model3DBoundsSnapshot = new Map();

function isSameBounds(a: Model3DBounds | undefined, b: Model3DBounds): boolean {
  return !!a
    && a.x === b.x
    && a.y === b.y
    && a.width === b.width
    && a.height === b.height;
}

function emit(): void {
  snapshot = new Map(boundsByComponentId);
  listeners.forEach(listener => listener());
}

/** 发布或清除某个 3D 控件的可见模型包围框（单位为组件本地设计像素）。 */
export function publishModel3DBounds(componentId: string, bounds: Model3DBounds | null): void {
  if (!bounds || !Number.isFinite(bounds.width) || !Number.isFinite(bounds.height)
      || bounds.width <= 0 || bounds.height <= 0) {
    if (boundsByComponentId.delete(componentId)) {
      emit();
    }
    return;
  }

  if (isSameBounds(boundsByComponentId.get(componentId), bounds)) {
    return;
  }
  boundsByComponentId.set(componentId, bounds);
  emit();
}

export function subscribeModel3DBounds(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getModel3DBoundsSnapshot(): Model3DBoundsSnapshot {
  return snapshot;
}
