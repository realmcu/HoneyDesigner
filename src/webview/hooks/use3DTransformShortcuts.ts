import { useEffect, useRef, useState } from 'react';
import { useDesignerStore } from '../store';
import { pushHistory, resetHistoryCoalescing, withoutHistory } from '../store/history';
import type { Component } from '../types';

export type Transform3DMode = 'rotate' | 'scale';

export interface Active3DTransform {
  mode: Transform3DMode;
  rotationX: number;
  rotationY: number;
  rotationZ: number;
  scale: number;
}

interface TransformSession {
  mode: Transform3DMode;
  componentId: string;
  initialComponents: Component[];
  initialData: Record<string, any>;
  initialRotationX: number;
  initialRotationY: number;
  initialRotationZ: number;
  initialScale: number;
  startX: number;
  startY: number;
  hasStart: boolean;
  moved: boolean;
}

const DEGREES_PER_PIXEL = 0.5;
const SCALE_SENSITIVITY = 0.005;
const MIN_SCALE = 0.01;
const MAX_SCALE = 10000;

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
}

function readNumber(value: unknown, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

function normalizeAngle(degrees: number): number {
  const normalized = ((((degrees + 180) % 360) + 360) % 360) - 180;
  return Math.round(normalized * 100) / 100;
}

function getSingleSelected3DComponent(): Component | null {
  const state = useDesignerStore.getState();
  const ids = new Set<string>();
  if (state.selectedComponent) ids.add(state.selectedComponent);
  state.selectedComponents?.forEach((id) => ids.add(id));
  if (ids.size !== 1) return null;

  const id = [...ids][0];
  const component = state.components.find((c) => c.id === id);
  if (!component || component.type !== 'hg_3d' || component.locked) return null;
  return component;
}

/**
 * 选中单个 3D 组件后，按主流 3D 软件的模态变换习惯操作：
 * R 旋转（水平移动改 Y，垂直移动改 X），S 缩放（右/上增大）；
 * 左键或 Enter 确认，右键或 Esc 取消。
 */
export function use3DTransformShortcuts(): Active3DTransform | null {
  const [active, setActive] = useState<Active3DTransform | null>(null);
  const sessionRef = useRef<TransformSession | null>(null);
  const pointerRef = useRef({ x: 0, y: 0 });
  const hasPointerRef = useRef(false);
  const swallowNextMouseUpRef = useRef(false);
  const swallowNextClickRef = useRef(false);
  const suppressContextMenuUntilRef = useRef(0);

  useEffect(() => {
    const endSession = (confirm: boolean, suppressPointerEvents = false) => {
      const session = sessionRef.current;
      if (!session) return;
      sessionRef.current = null;
      if (suppressPointerEvents) {
        swallowNextMouseUpRef.current = true;
      }

      if (!session.moved) {
        setActive(null);
        return;
      }

      // 预览阶段用 withoutHistory 高频更新，确认时再把变换前的快照记成一步撤销。
      if (confirm) {
        useDesignerStore.setState((state) => ({
          undoStack: pushHistory(state.undoStack, session.initialComponents),
          redoStack: [],
        }));
        resetHistoryCoalescing();
        useDesignerStore.getState().saveToFile();
      } else {
        withoutHistory(() => {
          useDesignerStore.getState().updateComponent(
            session.componentId,
            { data: session.initialData },
            { save: false }
          );
        });
        resetHistoryCoalescing();
        useDesignerStore.getState().saveToFile();
      }
      setActive(null);
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (sessionRef.current) {
        // 模态变换期间拦住其它快捷键，避免方向键仍去移动控件或 Esc 先清掉选区。
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopImmediatePropagation();
          endSession(false);
          return;
        }
        if (event.key === 'Enter') {
          event.preventDefault();
          event.stopImmediatePropagation();
          endSession(true);
          return;
        }
        if (event.key === 'Shift' || event.key === 'Control' || event.key === 'Alt' || event.key === 'Meta') {
          return;
        }
        event.preventDefault();
        event.stopImmediatePropagation();
        return;
      }

      if (event.defaultPrevented || event.repeat) return;
      if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
      if (isEditableTarget(event.target)) return;

      const key = event.key.toLowerCase();
      if (key !== 'r' && key !== 's') return;

      const component = getSingleSelected3DComponent();
      if (!component) return;

      const data = component.data || {};
      const initialRotationX = readNumber(data.rotationX, 0);
      const initialRotationY = readNumber(data.rotationY, 0);
      const initialRotationZ = readNumber(data.rotationZ, 0);
      const initialScale = readNumber(data.scale, 5);
      const pointer = pointerRef.current;
      const hasPointer = hasPointerRef.current;

      sessionRef.current = {
        mode: key === 'r' ? 'rotate' : 'scale',
        componentId: component.id,
        initialComponents: useDesignerStore.getState().components,
        initialData: { ...data },
        initialRotationX,
        initialRotationY,
        initialRotationZ,
        initialScale,
        startX: pointer.x,
        startY: pointer.y,
        hasStart: hasPointer,
        moved: false,
      };

      event.preventDefault();
      event.stopImmediatePropagation();
      setActive({
        mode: key === 'r' ? 'rotate' : 'scale',
        rotationX: initialRotationX,
        rotationY: initialRotationY,
        rotationZ: initialRotationZ,
        scale: initialScale,
      });
    };

    const handleMouseMove = (event: MouseEvent) => {
      pointerRef.current = { x: event.clientX, y: event.clientY };
      hasPointerRef.current = true;

      const session = sessionRef.current;
      if (!session) return;

      event.preventDefault();
      event.stopImmediatePropagation();

      if (!session.hasStart) {
        session.startX = event.clientX;
        session.startY = event.clientY;
        session.hasStart = true;
        return;
      }

      const dx = event.clientX - session.startX;
      const dy = event.clientY - session.startY;
      if (!session.moved && Math.hypot(dx, dy) < 1) return;
      session.moved = true;

      const component = useDesignerStore.getState().components.find((c) => c.id === session.componentId);
      if (!component) return;

      if (session.mode === 'rotate') {
        const rotationX = normalizeAngle(session.initialRotationX + dy * DEGREES_PER_PIXEL);
        const rotationY = normalizeAngle(session.initialRotationY + dx * DEGREES_PER_PIXEL);
        const nextData = { ...session.initialData, rotationX, rotationY };
        withoutHistory(() => {
          useDesignerStore.getState().updateComponent(
            session.componentId,
            { data: nextData },
            { save: false }
          );
        });
        setActive({
          mode: 'rotate',
          rotationX,
          rotationY,
          rotationZ: session.initialRotationZ,
          scale: session.initialScale,
        });
      } else {
        const factor = Math.exp((dx - dy) * SCALE_SENSITIVITY);
        const scale = Math.round(
          Math.min(MAX_SCALE, Math.max(MIN_SCALE, session.initialScale * factor)) * 1000
        ) / 1000;
        const nextData = { ...session.initialData, scale };
        withoutHistory(() => {
          useDesignerStore.getState().updateComponent(
            session.componentId,
            { data: nextData },
            { save: false }
          );
        });
        setActive({
          mode: 'scale',
          rotationX: session.initialRotationX,
          rotationY: session.initialRotationY,
          rotationZ: session.initialRotationZ,
          scale,
        });
      }
    };

    const handleMouseDown = (event: MouseEvent) => {
      if (!sessionRef.current) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (event.button === 0) {
        endSession(true, true);
      } else if (event.button === 2) {
        suppressContextMenuUntilRef.current = Date.now() + 1000;
        endSession(false, true);
      }
    };

    const handleMouseUp = (event: MouseEvent) => {
      if (swallowNextMouseUpRef.current) {
        swallowNextMouseUpRef.current = false;
        if (event.button === 0) {
          swallowNextClickRef.current = true;
          // 极少数情况下确认点击不会产生 click 事件，避免吞掉下一次正常点击。
          window.setTimeout(() => {
            swallowNextClickRef.current = false;
          }, 250);
        }
        event.preventDefault();
        event.stopImmediatePropagation();
        return;
      }
      if (sessionRef.current) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    };

    const handleClick = (event: MouseEvent) => {
      if (swallowNextClickRef.current) {
        swallowNextClickRef.current = false;
        event.preventDefault();
        event.stopImmediatePropagation();
        return;
      }
      if (sessionRef.current) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    };

    const handleContextMenu = (event: MouseEvent) => {
      if (sessionRef.current || Date.now() < suppressContextMenuUntilRef.current) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    };

    const handleWindowBlur = () => {
      if (sessionRef.current) {
        endSession(false);
      }
    };

    window.addEventListener('keydown', handleKeyDown, true);
    window.addEventListener('mousemove', handleMouseMove, true);
    window.addEventListener('mousedown', handleMouseDown, true);
    window.addEventListener('mouseup', handleMouseUp, true);
    window.addEventListener('click', handleClick, true);
    window.addEventListener('contextmenu', handleContextMenu, true);
    window.addEventListener('blur', handleWindowBlur);

    return () => {
      window.removeEventListener('keydown', handleKeyDown, true);
      window.removeEventListener('mousemove', handleMouseMove, true);
      window.removeEventListener('mousedown', handleMouseDown, true);
      window.removeEventListener('mouseup', handleMouseUp, true);
      window.removeEventListener('click', handleClick, true);
      window.removeEventListener('contextmenu', handleContextMenu, true);
      window.removeEventListener('blur', handleWindowBlur);
      sessionRef.current = null;
    };
  }, []);

  return active;
}
