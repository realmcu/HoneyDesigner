/**
 * 写本地文件夹失败时给用户看的提示。
 *
 * 浏览器给的原文（「An operation that depends on state cached in an interface object…」、
 * 「A requested file or directory could not be found…」）对用户毫无指导意义；
 * 导入弹框和启动页都会碰到同一批错误，提示统一放这里，避免两处措辞分叉。
 */
import { t } from '../../webview/i18n';
import { failedWritePath, isMissingDirectory, isStaleDirectoryHandle } from '../host/projectStore';

/** 不是文件夹写入类错误时返回 undefined，调用方按原逻辑处理 */
export function describeFolderError(error: unknown): string | undefined {
    if (!isStaleDirectoryHandle(error) && !isMissingDirectory(error)) {
        return undefined;
    }
    const file = failedWritePath(error);
    // 已经自动重试过几次仍失败：最常见的原因是安全软件或同步盘在扫描、锁住刚建的文件
    return file
        ? t('Writing "{0}" was interrupted by another program, even after several retries. Security software or a sync tool (such as OneDrive) may be scanning new files. Files already written are kept. Try again, choose a folder outside synced locations, or save into this browser instead.', file)
        : t('The browser lost access to that folder. It may have been moved, renamed, or changed by another program or a sync tool. Choose the save location again, or save into this browser instead.');
}
