import { describe, expect, it } from 'vitest'
import { SyncQueue, type SyncQueueTask } from './sync-queue'

/** 手动推进的假时钟：记录每次 sleep 的时长，测试里按需放行 */
interface Harness {
  queue: SyncQueue
  started: number[]
  sleeps: number[]
  cancelled: number[]
  enqueue: (id: number, owner?: string) => boolean
  finish: (id: number) => Promise<void>
  wake: () => Promise<void>
  flush: () => Promise<void>
}

function harness(opts: { concurrency?: number; gapMs?: number; random?: number } = {}): Harness {
  const started: number[] = []
  const finishers = new Map<number, () => void>()
  const sleeps: number[] = []
  const wakeups: (() => void)[] = []
  const cancelled: number[] = []
  const queue = new SyncQueue({
    concurrency: () => opts.concurrency ?? 1,
    gapMs: () => opts.gapMs ?? 1000,
    random: () => opts.random ?? 0.5,
    sleep: (ms) =>
      new Promise<void>((resolve) => {
        sleeps.push(ms)
        wakeups.push(resolve)
      })
  })
  const enqueue = (id: number, owner = 'schedule'): boolean =>
    queue.enqueue({
      userId: id,
      owner,
      run: () =>
        new Promise<void>((resolve, reject) => {
          started.push(id)
          finishers.set(id, () => resolve())
          if (id < 0) reject(new Error('boom'))
        }),
      onCancelled: () => cancelled.push(id)
    })
  const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0))
  const finish = async (id: number): Promise<void> => {
    finishers.get(id)?.()
    await flush()
  }
  const wake = async (): Promise<void> => {
    wakeups.shift()?.()
    await flush()
  }
  return { queue, started, sleeps, cancelled, enqueue, finish, wake, flush }
}

describe('SyncQueue', () => {
  it('同一时刻到点的作者按顺序一个一个跑，不会同时开跑', async () => {
    const h = harness()
    for (const id of [1, 2, 3]) h.enqueue(id)
    await h.flush()
    expect(h.started).toEqual([1])
    expect(h.queue.pendingCount).toBe(2)
  })

  it('队列空了不用等间隔', async () => {
    const h = harness()
    h.enqueue(1)
    await h.flush()
    await h.finish(1)
    expect(h.sleeps).toEqual([])
  })

  it('跑完一个先等间隔再开下一个', async () => {
    const h = harness({ gapMs: 1000, random: 0.5 })
    h.enqueue(1)
    h.enqueue(2)
    await h.flush()
    await h.finish(1)
    expect(h.started).toEqual([1])
    expect(h.sleeps).toEqual([1000])
    await h.wake()
    expect(h.started).toEqual([1, 2])
  })

  it('间隔带 ±50% 随机抖动', async () => {
    for (const [random, expected] of [
      [0, 500],
      [0.999, 1499]
    ]) {
      const h = harness({ gapMs: 1000, random })
      h.enqueue(1)
      h.enqueue(2)
      await h.flush()
      await h.finish(1)
      expect(h.sleeps[0]).toBe(expected)
      await h.wake()
    }
  })

  it('已在排队或正在同步的作者不会重复入队（跨归属去重）', async () => {
    const h = harness()
    expect(h.enqueue(1, 'schedule')).toBe(true)
    expect(h.enqueue(2, 'batch-a')).toBe(true)
    await h.flush()
    expect(h.enqueue(1, 'batch-b')).toBe(false) // 正在跑
    expect(h.enqueue(2, 'schedule')).toBe(false) // 在排队
    expect(h.queue.pendingCount).toBe(1)
  })

  it('并发数 2 时同时最多跑 2 个', async () => {
    const h = harness({ concurrency: 2 })
    for (const id of [1, 2, 3]) h.enqueue(id)
    await h.flush()
    expect(h.started).toEqual([1, 2])
  })

  it('某个作者同步出错不影响后面的', async () => {
    const h = harness({ gapMs: 0 })
    h.enqueue(-1)
    h.enqueue(2)
    await h.flush()
    await h.wake()
    expect(h.started).toEqual([-1, 2])
  })

  it('按归属取消排队只移除该归属任务，不动其他归属和正在执行的任务', async () => {
    const h = harness()
    h.enqueue(1, 'batch-a') // 正在执行
    h.enqueue(2, 'batch-a')
    h.enqueue(3, 'schedule')
    h.enqueue(4, 'batch-b')
    await h.flush()
    const removed = h.queue.cancelPending('batch-a')
    expect(removed.map((task: SyncQueueTask) => task.userId)).toEqual([2])
    expect(h.cancelled).toEqual([2])
    expect(h.queue.pendingCount).toBe(2)
    expect(h.queue.isPending(3)).toBe(true)
    expect(h.queue.isPending(4)).toBe(true)
    expect(h.queue.isActive(1)).toBe(true)
    expect(h.queue.getActive('batch-a').map((task: SyncQueueTask) => task.userId)).toEqual([1])
    await h.finish(1)
    await h.wake()
    expect(h.started).toEqual([1, 3])
  })

  it('clear 清空排队并回调取消，但不打断正在跑的', async () => {
    const h = harness()
    for (const id of [1, 2, 3]) h.enqueue(id)
    await h.flush()
    h.queue.clear()
    expect(h.queue.pendingCount).toBe(0)
    expect(h.queue.isActive(1)).toBe(true)
    expect(h.cancelled).toEqual([2, 3])
    expect(h.started).toEqual([1])
  })

  it('按定时归属取消排队时，手动批次的等待作者保留并继续执行', async () => {
    const h = harness()
    h.enqueue(9, 'schedule') // 正在执行
    h.enqueue(10, 'schedule')
    h.enqueue(1, 'batch-manual')
    await h.flush()
    const removed = h.queue.cancelPending('schedule')
    expect(removed.map((task: SyncQueueTask) => task.userId)).toEqual([10])
    expect(h.cancelled).toEqual([10])
    expect(h.queue.isActive(9)).toBe(true)
    expect(h.queue.isPending(1)).toBe(true)
    await h.finish(9)
    await h.wake()
    expect(h.started).toEqual([9, 1])
  })
})
