/**
 * 从设计器内存态生成选区快照（webview 侧）
 *
 * 只读 store，不写盘、不改状态：外部 AI 读到的坐标就是用户此刻在画布上看到的，
 * 包括拖动后还没保存的位置。
 *
 * 工程相关的信息（根目录、相对路径、工程名）由宿主补齐——webview 不知道工程根在哪。
 */
import type { Component } from '../../hml/types';
import type { RawSelectionSnapshot, SelectedComponentInfo } from '../../shared/selectionContract';

export type { RawSelectionSnapshot };

export interface SelectionSourceState {
    components: Component[];
    /** 主选中控件：属性面板和画布高亮都读它 */
    selectedComponent: string | null;
    /** 多选列表；有些路径（如打开文件时恢复视图状态）只写了 selectedComponent，没同步这里 */
    selectedComponents: string[];
    currentFilePath?: string;
    isDirty: boolean;
    docRevision: number;
}

function isEntryView(component: Component): boolean {
    return component.type === 'hg_view' && (component.data?.entry === true || component.data?.entry === 'true');
}

/** 沿 parent 链找到最外层的 hg_view（选中控件所在的页面） */
function findPageView(components: Component[], componentId: string | undefined): Component | undefined {
    if (!componentId) {
        return undefined;
    }
    const byId = new Map(components.map(c => [c.id, c]));
    let current = byId.get(componentId);
    let outermostView: Component | undefined;
    // 防御：损坏的数据可能让 parent 成环，最多走 components.length 步
    for (let step = 0; current && step <= components.length; step++) {
        if (current.type === 'hg_view') {
            outermostView = current;
        }
        const parentId = current.parent;
        if (!parentId) {
            break;
        }
        current = byId.get(parentId);
    }
    return outermostView;
}

/**
 * 用户眼里的选区 = 主选中控件 + 多选列表，去重。
 *
 * 两个字段不总是同步：打开文件恢复视图状态时只写 selectedComponent，
 * 多选列表还是空的，这时界面上明明高亮着控件。以主选中为准排在第一位，
 * 后面接多选列表里的其他控件。
 */
export function resolveSelectedIds(state: Pick<SelectionSourceState, 'selectedComponent' | 'selectedComponents'>): string[] {
    const ids: string[] = [];
    const seen = new Set<string>();
    const push = (id: string | null | undefined) => {
        if (id && !seen.has(id)) {
            seen.add(id);
            ids.push(id);
        }
    };
    push(state.selectedComponent);
    for (const id of state.selectedComponents || []) {
        push(id);
    }
    return ids;
}

/**
 * 生成快照。
 * - 单选 / 多选 / 空选区都能表达：空选区时 ids 与 components 都是空数组。
 * - 选中控件在 components 里找不到（例如刚被删除）时跳过，id 也不出现在结果里。
 */
export function buildRawSelectionSnapshot(state: SelectionSourceState): RawSelectionSnapshot {
    const byId = new Map(state.components.map(c => [c.id, c]));
    const components: SelectedComponentInfo[] = [];
    const ids: string[] = [];

    for (const id of resolveSelectedIds(state)) {
        const component = byId.get(id);
        if (!component) {
            continue;
        }
        ids.push(component.id);
        components.push({
            id: component.id,
            name: component.name || component.id,
            type: component.type,
            parent: component.parent ?? null,
            position: {
                x: component.position.x,
                y: component.position.y,
                width: component.position.width,
                height: component.position.height,
            },
        });
    }

    // 页面：优先取选中控件所在的最外层 hg_view；空选区时退回入口 view
    let pageView = findPageView(state.components, ids[0]);
    if (!pageView) {
        pageView = state.components.find(isEntryView) ?? state.components.find(c => c.type === 'hg_view');
    }

    return {
        filePath: state.currentFilePath || '',
        page: {
            viewId: pageView ? pageView.id : null,
            entry: pageView ? isEntryView(pageView) : false,
        },
        selection: { ids, components },
        dirty: state.isDirty === true,
        revision: state.docRevision,
    };
}
