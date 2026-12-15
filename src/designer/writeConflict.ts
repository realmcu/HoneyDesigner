/**
 * 写盘冲突判定（纯函数，不碰文件系统）。
 *
 * 设计器保存时会直接覆盖磁盘，而外部 AI 也在写同一份 HML。两者中间没有协调，
 * 谁后写谁就把对方静默抹掉。这里给写盘前加一道闸：磁盘内容还是本面板上次读写时的
 * 那一份才允许写，否则判为冲突，交给用户决定。
 *
 * 判定用的是「本面板已知的磁盘内容 hash」（baseline），不是时间戳：
 * 时间戳分不清「我们刚写的」和「别人刚写的」。
 */
import * as path from 'path';

export type WriteDecision =
    /** 磁盘没被别人动过，可以写 */
    | { kind: 'write' }
    /** 磁盘已经是这份内容，不用写 */
    | { kind: 'unchanged' }
    /** 磁盘被外部改过，不能覆盖 */
    | { kind: 'conflict' };

export interface WriteDecisionInput {
    /** 磁盘当前内容；文件不存在时为 undefined */
    diskContent: string | undefined;
    /** 本面板已知的磁盘内容 hash；不知道时为 undefined */
    baselineHash: string | undefined;
    /** 准备写入的内容 hash */
    contentHash: string;
    hash: (text: string) => string;
}

export function decideWrite(input: WriteDecisionInput): WriteDecision {
    const { diskContent, baselineHash, contentHash, hash } = input;

    // 新文件：没有可冲突的对象
    if (diskContent === undefined) {
        return { kind: 'write' };
    }

    const diskHash = hash(diskContent);
    if (diskHash === contentHash) {
        return { kind: 'unchanged' };
    }

    // 不知道 baseline（如刚打开面板尚未记录）时无法判断谁改的，按可写处理：
    // 否则每次第一次保存都会报冲突。baseline 在加载和每次写盘后都会记录。
    if (baselineHash === undefined || diskHash === baselineHash) {
        return { kind: 'write' };
    }

    return { kind: 'conflict' };
}

/** 冲突副本的时间标签：20261214-183000 */
export function conflictTimestamp(timestamp: Date): string {
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${timestamp.getFullYear()}${pad(timestamp.getMonth() + 1)}${pad(timestamp.getDate())}`
        + `-${pad(timestamp.getHours())}${pad(timestamp.getMinutes())}${pad(timestamp.getSeconds())}`;
}

/**
 * 冲突副本路径。
 *
 * 放在工程根的 `.honeygui/conflicts/` 下：`ui/` 下的 `.hml` 都会被工程扫描当成设计文件，
 * 多一份就可能被代码生成扫进去。拿不到工程根时退回同目录，用不会匹配 `.hml` 的扩展名。
 *
 * @param exists 判断路径是否已存在，用于同一秒内多次冲突时加序号
 */
export function buildConflictCopyPath(
    filePath: string,
    projectRoot: string | undefined,
    timestamp: Date,
    exists: (candidate: string) => boolean = () => false,
): string {
    const base = path.basename(filePath, path.extname(filePath));
    const stamp = conflictTimestamp(timestamp);

    const candidateAt = (index: number): string => {
        const suffix = index === 0 ? '' : `-${index + 1}`;
        return projectRoot
            ? path.join(projectRoot, '.honeygui', 'conflicts', `${base}-${stamp}${suffix}.hml`)
            : path.join(path.dirname(filePath), `${base}.conflict-${stamp}${suffix}.hml.txt`);
    };

    let index = 0;
    let candidate = candidateAt(index);
    while (exists(candidate) && index < 50) {
        index++;
        candidate = candidateAt(index);
    }
    return candidate;
}
