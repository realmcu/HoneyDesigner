/**
 * 实时选区数据契约
 *
 * 外部 AI（MCP 客户端）通过 `get_current_selection` 读到的就是这里的结构。
 * 数据取自设计器画布的**当前内存状态**，不读磁盘、不触发保存：刚拖动完还没落盘的
 * 坐标，AI 也能读到。
 *
 * 只放类型，不放实现——宿主（VS Code / 浏览器）和 webview 都要引用它。
 */

/** 控件在设计器里的位置尺寸（画布坐标，单位与 project.json 的 resolution 一致） */
export interface SelectionPosition {
    x: number;
    y: number;
    width: number;
    height: number;
}

/** 一个被选中的控件 */
export interface SelectedComponentInfo {
    id: string;
    /** 设计器里显示的控件名（默认等于 id，可重命名） */
    name: string;
    /** HML 标签名，如 hg_button */
    type: string;
    /** 父节点 id；顶层控件为 null */
    parent: string | null;
    position: SelectionPosition;
}

/**
 * webview 能独立给出的部分：宿主再补 project / file.relativePath / source / capturedAt。
 * webview 不知道工程根在哪，所以这两段分开。
 */
export interface RawSelectionSnapshot {
    filePath: string;
    page: {
        viewId: string | null;
        entry: boolean;
    };
    selection: {
        ids: string[];
        components: SelectedComponentInfo[];
    };
    dirty: boolean;
    revision: number;
}

/** 选区快照：AI 读选区拿到的唯一结构 */
export interface SelectionSnapshot {
    /** 快照来源：VS Code 扩展版 / 浏览器版 */
    source: 'vscode' | 'web';
    project: {
        /** 工程根目录的绝对路径；浏览器版是页面内的虚拟路径 */
        root: string;
        /** project.json 里的 name，读不到时退回目录名 */
        name: string;
    };
    file: {
        /** 当前设计器打开的文件路径 */
        path: string;
        /** 相对工程根目录的 POSIX 路径，如 ui/main.hml */
        relativePath: string;
    };
    /**
     * 选中控件所在的页面（最外层 hg_view）。
     * 空选区时给当前文件的入口 view，只想表达「用户没选东西」时也可以忽略它。
     */
    page: {
        viewId: string | null;
        /** 该 view 是否是这个工程的入口页（entry="true"） */
        entry: boolean;
    };
    selection: {
        ids: string[];
        /** 与 ids 一一对应；ids 为空时这里也是空数组 */
        components: SelectedComponentInfo[];
    };
    /**
     * 快照取自内存态时工程是否有未保存改动。
     * 为 true 说明磁盘上的 HML 与 AI 看到的坐标可能不一致。
     */
    dirty: boolean;
    /** webview 的内容版本号，每次编辑递增；用来判断两次读取之间内容有没有变 */
    revision: number;
    /** 快照生成时间（毫秒时间戳） */
    capturedAt: number;
}

/** 读选区失败时的错误码 */
export type SelectionErrorCode =
    /** 没有打开任何 HoneyDesigner 编辑器 */
    | 'NO_ACTIVE_DESIGNER'
    /** 编辑器开着，但 webview 还没完成加载（启动中/正在刷新） */
    | 'DESIGNER_NOT_READY'
    /** webview 在超时时间内没有回快照 */
    | 'SELECTION_TIMEOUT'
    /** 浏览器版：页面没有把当前会话连接给外部 AI */
    | 'NOT_CONNECTED'
    /** 浏览器版：同时有多个标签页连着，无法确定读哪一个 */
    | 'AMBIGUOUS_SESSION';
