/**
 * 后台构建任务表。
 *
 * 一次全量编译可能要几分钟，把 HTTP 请求挂在那儿等结果，客户端只能设一个很长的超时——
 * 超时了 AI 就再也拿不到结果，而编译其实还在跑。所以构建改成「立刻返回任务号，之后查状态」。
 *
 * 同一时刻只允许一个构建：两次编译会往同一个 build 目录里写，互相踩。
 * 已有任务在跑时，start() 直接返回正在跑的那个，调用方拿到的是同一个 jobId。
 *
 * 纯逻辑，不依赖 vscode，可单独测试。
 */

export type BuildJobState = 'running' | 'succeeded' | 'failed';

export interface BuildJob<T> {
    id: string;
    state: BuildJobState;
    /** 毫秒时间戳 */
    startedAt: number;
    /** 结束时间；running 时为空 */
    finishedAt?: number;
    /** 成功时的结果 */
    result?: T;
    /** 失败原因（任务本身抛错，与 T 里自带的失败信息不同） */
    error?: string;
}

/** 保留多少个历史任务，避免长时间运行后无限增长 */
const MAX_RETAINED_JOBS = 20;

export class BuildJobStore<T> {
    private readonly jobs = new Map<string, BuildJob<T>>();
    private activeId: string | null = null;
    private sequence = 0;

    /**
     * 启动一个任务。
     *
     * 已有任务在跑时不再新建，返回那个正在跑的任务——调用方能从 `state` 看出来
     * 「你要的结果还没好，等这一个就行」。
     */
    start(run: () => Promise<T>): BuildJob<T> {
        const active = this.activeId ? this.jobs.get(this.activeId) : undefined;
        if (active && active.state === 'running') {
            return active;
        }

        this.sequence += 1;
        const job: BuildJob<T> = {
            id: `build-${this.sequence}`,
            state: 'running',
            startedAt: Date.now(),
        };
        this.jobs.set(job.id, job);
        this.activeId = job.id;
        this.trim();

        void Promise.resolve()
            .then(run)
            .then(
                result => {
                    job.result = result;
                    job.state = 'succeeded';
                },
                error => {
                    job.error = error instanceof Error ? error.message : String(error);
                    job.state = 'failed';
                }
            )
            .finally(() => {
                job.finishedAt = Date.now();
            });

        return job;
    }

    get(jobId: string): BuildJob<T> | undefined {
        return this.jobs.get(jobId);
    }

    /** 最近一个任务（不论状态） */
    latest(): BuildJob<T> | undefined {
        const entries = [...this.jobs.values()];
        return entries[entries.length - 1];
    }

    /** 只保留最近的任务，正在跑的永不删除 */
    private trim(): void {
        if (this.jobs.size <= MAX_RETAINED_JOBS) {
            return;
        }
        for (const [id, job] of this.jobs) {
            if (this.jobs.size <= MAX_RETAINED_JOBS) {
                break;
            }
            if (job.state === 'running') {
                continue;
            }
            this.jobs.delete(id);
        }
    }
}
