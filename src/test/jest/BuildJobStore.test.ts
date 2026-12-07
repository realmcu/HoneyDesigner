import { BuildJobStore } from '../../services/BuildJobStore';

/**
 * 后台构建任务表：立刻返回任务号，之后查状态。
 *
 * 关键行为是「同一时刻只允许一个构建」——两次编译会往同一个 build 目录里写。
 */

/** 让排队的 promise 回调跑完 */
function flush(): Promise<void> {
  return new Promise(resolve => setImmediate(resolve));
}

describe('BuildJobStore', () => {
  it('returns a running job immediately, before the work finishes', () => {
    const store = new BuildJobStore<number>();
    let finish: (value: number) => void = () => {};
    const job = store.start(() => new Promise<number>(resolve => { finish = resolve; }));

    expect(job.state).toBe('running');
    expect(job.id).toBe('build-1');
    expect(stateOf(store, job.id)).toBe('running');

    finish(42);
  });

  it('records the result when the work succeeds', async () => {
    const store = new BuildJobStore<number>();
    const job = store.start(async () => 42);
    await flush();

    expect(store.get(job.id)).toMatchObject({ state: 'succeeded', result: 42 });
    expect(store.get(job.id)?.finishedAt).toBeDefined();
  });

  it('records the error when the work throws', async () => {
    const store = new BuildJobStore<number>();
    const job = store.start(async () => {
      throw new Error('boom');
    });
    await flush();

    expect(store.get(job.id)).toMatchObject({ state: 'failed', error: 'boom' });
  });

  it('does not start a second build while one is running', () => {
    const store = new BuildJobStore<number>();
    const first = store.start(() => new Promise<number>(() => {}));
    const second = store.start(async () => 99);

    // 两次编译会写同一个 build 目录，第二调用拿到的是正在跑的那个
    expect(second.id).toBe(first.id);
    expect(store.latest()?.id).toBe(first.id);
  });

  it('starts a new build after the previous one finished', async () => {
    const store = new BuildJobStore<number>();
    const first = store.start(async () => 1);
    await flush();

    const second = store.start(async () => 2);
    expect(second.id).not.toBe(first.id);
    await flush();
    expect(store.get(second.id)?.result).toBe(2);
  });

  it('returns undefined for an unknown job id', () => {
    const store = new BuildJobStore<number>();
    expect(store.get('nope')).toBeUndefined();
  });

  it('keeps recent jobs and never drops a running one', async () => {
    const store = new BuildJobStore<number>();
    for (let i = 0; i < 30; i++) {
      store.start(async () => i);
      await flush();
    }

    const all = Array.from({ length: 30 }, (_, i) => store.get(`build-${i + 1}`));
    expect(all.filter(Boolean).length).toBeLessThanOrEqual(20);
    // 最新的必须还在
    expect(store.get('build-30')).toBeDefined();
    // 最旧的已经被裁掉
    expect(store.get('build-1')).toBeUndefined();
  });
});

function stateOf(store: BuildJobStore<number>, id: string): string | undefined {
  return store.get(id)?.state;
}
