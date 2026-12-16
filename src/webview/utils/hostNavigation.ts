/**
 * 宿主提供的工程级导航（例如浏览器版 / DSH 面板的「返回工程列表」）。
 *
 * 设计器组件在 VS Code 扩展和浏览器版之间共用：VS Code 里工程由编辑器标签页管理，
 * 设计器内不需要也不应该出现「返回工程列表」；浏览器版（尤其是隐藏了顶部工程栏的
 * DSH 面板）则必须在设计器里提供这个入口。所以由宿主按需注册，菜单只在注册了时显示。
 */
import { useSyncExternalStore } from 'react';

export interface HostNavigation {
    /** 回到工程列表（启动页）；宿主负责先保存 */
    backToProjects(): void;
}

let current: HostNavigation | undefined;
const listeners = new Set<() => void>();

/**
 * 注册宿主导航；返回注销函数。同一时间只有一个工作台，后注册的覆盖先注册的，
 * 注销时只撤掉自己那份，避免卸载旧工作台时误删新工作台的注册。
 */
export function registerHostNavigation(navigation: HostNavigation): () => void {
    current = navigation;
    listeners.forEach(listener => listener());
    return () => {
        if (current === navigation) {
            current = undefined;
            listeners.forEach(listener => listener());
        }
    };
}

/** 当前宿主导航；VS Code 扩展里始终是 undefined */
export function useHostNavigation(): HostNavigation | undefined {
    return useSyncExternalStore(
        listener => {
            listeners.add(listener);
            return () => listeners.delete(listener);
        },
        () => current,
        () => undefined,
    );
}
