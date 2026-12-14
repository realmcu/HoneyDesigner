/**
 * 画布「点空白处取消选中」的判定。
 *
 * 空白处的按下还要用来启动长按框选、Ctrl/中键平移画布，所以不能一按下就清空：
 * 只有「在空白处按下 → 原地松开 → 期间没有进入框选」才算一次点空白。
 * 拖动超过阈值（平移画布、手抖拖出框选）都不清空，免得用户想挪一下视图就丢了选区。
 */

/** 按下到松开之间允许的位移（屏幕像素）；超过就算拖动，不算点击 */
export const BLANK_CLICK_MOVE_TOLERANCE = 4;

export interface BlankPress {
    /** 按下时的屏幕坐标 */
    clientX: number;
    clientY: number;
}

export interface BlankRelease {
    clientX: number;
    clientY: number;
    /** 这次按压期间是否进入过框选（长按 300ms 触发） */
    boxSelected: boolean;
}

/**
 * 判定一次按压是否是「点空白处」。
 * press 为 null 表示按下时不在空白处（点在控件上、或是平移画布的按键组合）。
 */
export function isBlankClick(press: BlankPress | null, release: BlankRelease): boolean {
    if (!press || release.boxSelected) {
        return false;
    }
    const dx = Math.abs(release.clientX - press.clientX);
    const dy = Math.abs(release.clientY - press.clientY);
    return dx <= BLANK_CLICK_MOVE_TOLERANCE && dy <= BLANK_CLICK_MOVE_TOLERANCE;
}
