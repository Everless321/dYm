import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { getBatchState, startBatch, stopBatch } from './batch-sync'
import { isUserSyncing, startUserSync, stopUserSync } from './syncer'
import { userSyncQueue } from './shared-sync-queue'

vi.mock('electron', () => ({ BrowserWindow: { getAllWindows: () => [] } }))
vi.mock('../../database', () => ({
  // 所有作者 auto_sync 均为 0：批次必须支持关闭自动同步的手动作者
  getUserById: (id: number) => (id === 6 ? undefined : { id, nickname: String(id), auto_sync: 0 })
}))
vi.mock('./syncer', () => ({
  isUserSyncing: vi.fn(),
  startUserSync: vi.fn(),
  stopUserSync: vi.fn()
}))
vi.mock('./shared-sync-queue', async () => {
  const { SyncQueue } = await vi.importActual<typeof import('../sync-queue')>('../sync-queue')
  return {
    userSyncQueue: new SyncQueue({
      concurrency: () => 1,
      gapMs: () => 0,
      sleep: () => Promise.resolve()
    })
  }
})

type SyncResultMock = {
  status: 'completed' | 'cancelled' | 'failed'
  downloaded: number
  skipped: number
}
interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (error: Error) => void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function mockPendingSyncs(): Map<number, Deferred<SyncResultMock>> {
  const calls = new Map<number, Deferred<SyncResultMock>>()
  vi.mocked(startUserSync).mockImplementation((id: number) => {
    const pending = deferred<SyncResultMock>()
    calls.set(id, pending)
    return pending.promise
  })
  return calls
}

beforeEach(() => {
  vi.mocked(isUserSyncing).mockReset()
  vi.mocked(isUserSyncing).mockImplementation((id: number) => id === 2)
  vi.mocked(startUserSync).mockReset()
  vi.mocked(startUserSync).mockResolvedValue({ status: 'completed', downloaded: 0, skipped: 0 })
  vi.mocked(stopUserSync).mockReset()
})

afterEach(() => {
  userSyncQueue.clear()
})

it('跨页名单去重、跳过活跃及已删除作者，单人失败不阻断，批次不可重入', async () => {
  expect(() => startBatch([1, -1])).toThrow()
  expect(startBatch([]).started).toBe(false)
  vi.mocked(startUserSync)
    .mockRejectedValueOnce(new Error('未就绪'))
    .mockResolvedValueOnce({ status: 'failed', downloaded: 0, skipped: 0 })
    .mockResolvedValueOnce({ status: 'completed', downloaded: 3, skipped: 1 })
  const started = startBatch([1, 1, 2, 3, 4, 6])
  expect(started).toMatchObject({ started: true, total: 5, skippedRunning: 1 })
  expect(started.batchId).toBeTruthy()
  expect(startBatch([4]).started).toBe(false)
  await vi.waitFor(() => expect(getBatchState()?.status).toBe('completed'))
  expect(getBatchState()).toMatchObject({
    batchId: started.batchId,
    processed: 5,
    succeeded: 1,
    failed: 2,
    skipped: 2,
    currentUserId: null
  })
  expect(vi.mocked(startUserSync).mock.calls.map(([id]) => id)).toEqual([1, 3, 4])
  expect(startUserSync).toHaveBeenLastCalledWith(4, {
    source: 'manual',
    trigger: 'batch',
    fullSync: false
  })
  expect(startBatch([2]).started).toBe(false)
})

it('全量参数透传到批次内每位创作者，默认仍为增量', async () => {
  vi.mocked(startUserSync).mockReset()
  vi.mocked(startUserSync).mockResolvedValue({ status: 'completed', downloaded: 1, skipped: 0 })
  const full = startBatch([1, 3], { fullSync: true })
  expect(full).toMatchObject({ started: true, batchId: expect.any(String) })
  await vi.waitFor(() => expect(getBatchState()?.status).toBe('completed'))
  expect(vi.mocked(startUserSync).mock.calls).toEqual([
    [1, { source: 'manual', trigger: 'batch', fullSync: true }],
    [3, { source: 'manual', trigger: 'batch', fullSync: true }]
  ])
  vi.mocked(startUserSync).mockReset()
  vi.mocked(startUserSync).mockResolvedValue({ status: 'completed', downloaded: 1, skipped: 0 })
  const incremental = startBatch([1])
  expect(incremental).toMatchObject({ started: true, batchId: expect.any(String) })
  await vi.waitFor(() => expect(getBatchState()?.status).toBe('completed'))
  expect(startUserSync).toHaveBeenLastCalledWith(1, {
    source: 'manual',
    trigger: 'batch',
    fullSync: false
  })
})

it('批次与定时共享队列：排队/执行中的同作者被定时去重，不重复排', async () => {
  const calls = mockPendingSyncs()
  const started = startBatch([1, 3])
  expect(started.started).toBe(true)
  await vi.waitFor(() => expect(calls.has(1)).toBe(true))
  // 1 正在执行、3 在批次队列排队；定时轮次不得重复入队
  expect(
    userSyncQueue.enqueue({ userId: 1, owner: 'schedule', run: () => Promise.resolve() })
  ).toBe(false)
  expect(
    userSyncQueue.enqueue({ userId: 3, owner: 'schedule', run: () => Promise.resolve() })
  ).toBe(false)
  expect(userSyncQueue.pendingCount).toBe(1)
  calls.get(1)!.resolve({ status: 'completed', downloaded: 1, skipped: 0 })
  await vi.waitFor(() => expect(calls.has(3)).toBe(true))
  calls.get(3)!.resolve({ status: 'completed', downloaded: 1, skipped: 0 })
  await vi.waitFor(() => expect(getBatchState()?.status).toBe('completed'))
  expect(vi.mocked(startUserSync).mock.calls.map(([id]) => id)).toEqual([1, 3])
})

it('停止整批取消本批排队与当前作者，保留其他归属的独立定时任务', async () => {
  const calls = mockPendingSyncs()
  const started = startBatch([1, 3, 4])
  expect(started.started).toBe(true)
  await vi.waitFor(() => expect(calls.has(1)).toBe(true))
  // 在队列末尾排一个独立定时任务
  expect(
    userSyncQueue.enqueue({ userId: 9, owner: 'schedule', run: () => Promise.resolve() })
  ).toBe(true)
  const stop = stopBatch(started.batchId!)
  expect(stop).toEqual({ stopped: true, batchId: started.batchId })
  expect(stopUserSync).toHaveBeenCalledTimes(1)
  expect(stopUserSync).toHaveBeenCalledWith(1)
  expect(stopUserSync).not.toHaveBeenCalledWith(9)
  // 本批排队 3、4 已移除，独立定时 9 仍在队列
  expect(userSyncQueue.isPending(3)).toBe(false)
  expect(userSyncQueue.isPending(4)).toBe(false)
  expect(userSyncQueue.isPending(9)).toBe(true)
  // 当前作者以 cancelled 收口
  calls.get(1)!.resolve({ status: 'cancelled', downloaded: 0, skipped: 0 })
  await vi.waitFor(() => expect(getBatchState()?.processed).toBe(3))
  expect(getBatchState()).toMatchObject({
    batchId: started.batchId,
    status: 'stopped',
    processed: 3,
    succeeded: 0,
    failed: 0,
    skipped: 3,
    currentUserId: null,
    currentNickname: ''
  })
  expect(vi.mocked(startUserSync).mock.calls.map(([id]) => id)).toEqual([1])
  // 独立定时任务仍会被执行并收尾
  await vi.waitFor(() => expect(userSyncQueue.pendingCount).toBe(0))
  await vi.waitFor(() => expect(userSyncQueue.isActive(9)).toBe(false))
})

it('停止时本批尚无作者在执行也能完整收敛，且不打断其他归属', async () => {
  const blocker = deferred<void>()
  expect(userSyncQueue.enqueue({ userId: 9, owner: 'schedule', run: () => blocker.promise })).toBe(
    true
  )
  const started = startBatch([1, 3])
  expect(started).toMatchObject({ started: true, total: 2, skippedRunning: 0 })
  expect(stopBatch(started.batchId!)).toEqual({ stopped: true, batchId: started.batchId })
  expect(stopUserSync).not.toHaveBeenCalled()
  expect(userSyncQueue.isPending(1)).toBe(false)
  expect(userSyncQueue.isPending(3)).toBe(false)
  expect(getBatchState()).toMatchObject({
    batchId: started.batchId,
    status: 'stopped',
    processed: 2,
    skipped: 2,
    currentUserId: null
  })
  expect(vi.mocked(startUserSync)).not.toHaveBeenCalled()
  blocker.resolve()
  await vi.waitFor(() => expect(userSyncQueue.isActive(9)).toBe(false))
})

it('过期 batchId 的停止请求不影响当前/新批次，已完成批次 stop 返回失败', async () => {
  const calls = mockPendingSyncs()
  const first = startBatch([1])
  await vi.waitFor(() => expect(calls.has(1)).toBe(true))
  expect(stopBatch(first.batchId!)).toEqual({ stopped: true, batchId: first.batchId })
  calls.get(1)!.resolve({ status: 'cancelled', downloaded: 0, skipped: 0 })
  await vi.waitFor(() => expect(getBatchState()?.status).toBe('stopped'))

  const second = startBatch([3])
  expect(second.started).toBe(true)
  expect(second.batchId).not.toBe(first.batchId)
  await vi.waitFor(() => expect(calls.has(3)).toBe(true))
  vi.mocked(stopUserSync).mockClear()
  // 旧批次（过期）停止请求：不得影响新批次
  expect(stopBatch(first.batchId!)).toEqual({ stopped: false, reason: '批次已变化' })
  expect(stopBatch('batch-old-unknown')).toEqual({ stopped: false, reason: '批次已变化' })
  expect(getBatchState()).toMatchObject({ batchId: second.batchId, status: 'running' })
  expect(stopUserSync).not.toHaveBeenCalled()
  expect(calls.get(3)!.promise).toBeDefined()
  calls.get(3)!.resolve({ status: 'completed', downloaded: 1, skipped: 0 })
  await vi.waitFor(() => expect(getBatchState()?.status).toBe('completed'))
  expect(stopBatch(second.batchId!)).toEqual({
    stopped: false,
    batchId: second.batchId,
    reason: '批次已结束'
  })
  expect(stopUserSync).not.toHaveBeenCalled()
  expect(stopBatch('')).toEqual({ stopped: false, reason: '批次标识无效' })
})

it('定时调度停止/重置只取消 schedule 归属排队，本批等待作者保留并继续执行', async () => {
  const calls = mockPendingSyncs()
  const started = startBatch([1, 3])
  expect(started.started).toBe(true)
  await vi.waitFor(() => expect(calls.has(1)).toBe(true))
  // 排一个独立定时任务，模拟到点入队
  expect(
    userSyncQueue.enqueue({ userId: 9, owner: 'schedule', run: () => Promise.resolve() })
  ).toBe(true)
  // 等价于 stopScheduler 的按 owner 取消
  userSyncQueue.cancelPending('schedule')
  expect(userSyncQueue.isPending(9)).toBe(false)
  expect(userSyncQueue.isPending(3)).toBe(true)
  expect(getBatchState()).toMatchObject({ batchId: started.batchId, status: 'running' })
  calls.get(1)!.resolve({ status: 'completed', downloaded: 1, skipped: 0 })
  await vi.waitFor(() => expect(calls.has(3)).toBe(true))
  calls.get(3)!.resolve({ status: 'completed', downloaded: 1, skipped: 0 })
  await vi.waitFor(() => expect(getBatchState()?.status).toBe('completed'))
  expect(vi.mocked(startUserSync).mock.calls.map(([id]) => id)).toEqual([1, 3])
  expect(getBatchState()).toMatchObject({ processed: 2, succeeded: 2 })
})
