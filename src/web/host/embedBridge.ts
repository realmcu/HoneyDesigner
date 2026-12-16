/**
 * 设计器 → 外层宿主（DSH 插件面板）的通知通道
 *
 * 面板里的设计器跑在 iframe 中，外层插件看不到 iframe 内部的导航：
 * 在启动页「打开本地文件夹」、切换 HML 文件，插件都不知道。插件要按会话记住
 * 「这个会话的设计器开着哪个工程、哪个文件」，切会话或重启 DSH 后才能回到原处，
 * 所以设计器在这些时刻主动 postMessage 给父窗口。
 *
 * 消息只带路径，不带文件内容；不在 iframe 里（独立网页版）时什么都不做。
 */

/** 设计器当前打开的工程；ws 为 null 表示回到了启动页 */
export interface EmbedProjectMessage {
    type: 'honeygui:project';
    ws: string | null;
}

/** 设计器当前打开的 HML（工程内相对路径） */
export interface EmbedFileMessage {
    type: 'honeygui:file';
    ws: string;
    file: string;
}

export type EmbedMessage = EmbedProjectMessage | EmbedFileMessage;

/**
 * 发给外层窗口。目标源用 '*'：面板宿主（DSH）与设计服务（127.0.0.1:<port>）不同源，
 * 设计器不知道宿主的源；消息只含本机工程路径，宿主自己会校验来源 iframe。
 */
export function postToEmbedder(message: EmbedMessage): void {
    const self = globalThis.window;
    const parent = self?.parent;
    if (!parent || parent === self) {
        return;
    }
    try {
        parent.postMessage(message, '*');
    } catch {
        // 外层窗口不接收时忽略
    }
}
