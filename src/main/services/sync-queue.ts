/**
 * 同步任务全局队列。
 *
 * 定时同步与批量同步共享同一个队列实例：到点的作者与手动批次统一按并发数排队执行，
 * 排队中或正在执行的同一作者只保留一个任务（跨批次/定时去重）。
 * 任务按 owner 归属，停止整批时只移除该批次的排队任务，不影响其他批次、定时任务
 * 以及不经队列的单人同步。
 */

export interface SyncQueueTask {
  /** 同作者去重键：排队中或执行中的同一 userId 只允许一个任务 */
  userId: number
  /** 任务归属（批次 id / 定时任务标识），用于按归属定点取消 */
  owner: string
  /** 真正执行同步；出错由队列收敛，不阻断后续任务 */
  run: () => Promise<void>
  /** 任务在开始执行前被取消（整批停止 / 清空队列）时调用 */
  onCancelled?: () => void
}

export interface SyncQueueOptions {
  /** 同时最多跑几个（每次调度时读取，改设置立即生效） */
  concurrency: () => number
  /** 一个跑完后，到同一槽位开下一个之前的基础间隔 */
  gapMs: () => number
  sleep?: (ms: number) => Promise<void>
  random?: () => number
}

const defaultSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

export class SyncQueue {
  private readonly pending: SyncQueueTask[] = []
  private readonly active = new Map<number, SyncQueueTask>()
  private slots = 0

  constructor(private readonly options: SyncQueueOptions) {}

  /** 入队；同一作者已在排队或正在执行时返回 false（不重复排队） */
  enqueue(task: SyncQueueTask): boolean {
    if (this.active.has(task.userId) || this.pending.some((item) => item.userId === task.userId))
      return false
    this.pending.push(task)
    this.pump()
    return true
  }

  get pendingCount(): number {
    return this.pending.length
  }

  isPending(userId: number): boolean {
    return this.pending.some((item) => item.userId === userId)
  }

  isActive(userId: number): boolean {
    return this.active.has(userId)
  }

  /** 指定归属当前正在执行的任务（并发 > 1 时可能有多个） */
  getActive(owner: string): SyncQueueTask[] {
    return Array.from(this.active.values()).filter((task) => task.owner === owner)
  }

  /** 移除某归属尚未开始的任务并回调取消；不动其他归属与正在执行的任务 */
  cancelPending(owner: string): SyncQueueTask[] {
    const removed: SyncQueueTask[] = []
    for (let i = 0; i < this.pending.length; ) {
      if (this.pending[i].owner === owner) {
        removed.push(...this.pending.splice(i, 1))
      } else {
        i++
      }
    }
    for (const task of removed) this.notifyCancelled(task)
    return removed
  }

  /** 清空排队（停止调度时用），正在跑的不打断；被移除任务回调取消，避免调用方状态悬空 */
  clear(): void {
    const removed = this.pending.splice(0, this.pending.length)
    for (const task of removed) this.notifyCancelled(task)
  }

  private notifyCancelled(task: SyncQueueTask): void {
    try {
      task.onCancelled?.()
    } catch (error) {
      console.error(`[SyncQueue] 用户 ${task.userId} 取消回调出错:`, (error as Error).message)
    }
  }

  private pump(): void {
    while (this.slots < Math.max(1, this.options.concurrency()) && this.pending.length > 0) {
      const task = this.pending.shift()!
      this.active.set(task.userId, task)
      this.slots++
      void this.runSlot(task)
    }
  }

  private async runSlot(task: SyncQueueTask): Promise<void> {
    try {
      await task.run()
    } catch (error) {
      console.error(`[SyncQueue] 用户 ${task.userId} 同步出错:`, (error as Error).message)
    } finally {
      this.active.delete(task.userId)
    }
    if (this.pending.length > 0) {
      const random = (this.options.random ?? Math.random)()
      const gap = Math.max(0, this.options.gapMs()) * (0.5 + random)
      await (this.options.sleep ?? defaultSleep)(Math.round(gap))
    }
    this.slots--
    this.pump()
  }
}
