import { expect, it, vi } from 'vitest'
import { getBatchState, startBatch } from './batch-sync'
import { startUserSync } from './syncer'
vi.mock('electron', () => ({ BrowserWindow: { getAllWindows: () => [] } }))
vi.mock('../../database', () => ({
  getUserById: (id: number) => (id === 6 ? undefined : { id, nickname: String(id), auto_sync: 0 })
}))
vi.mock('./syncer', () => ({ isUserSyncing: (id: number) => id === 2, startUserSync: vi.fn() }))

it('跨页名单去重、跳过活跃及已删除作者，单人失败不阻断，批次不可重入', async () => {
  expect(() => startBatch([1, -1])).toThrow()
  expect(startBatch([]).started).toBe(false)
  vi.mocked(startUserSync)
    .mockRejectedValueOnce(new Error('未就绪'))
    .mockResolvedValueOnce({ status: 'failed', downloaded: 0, skipped: 0 })
    .mockResolvedValueOnce({ status: 'completed', downloaded: 3, skipped: 1 })
  expect(startBatch([1, 1, 2, 3, 4, 6])).toMatchObject({
    started: true,
    total: 5,
    skippedRunning: 1
  })
  expect(startBatch([4]).started).toBe(false)
  await vi.waitFor(() => expect(getBatchState()?.status).toBe('completed'))
  expect(getBatchState()).toMatchObject({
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
  expect(startBatch([1, 3], { fullSync: true }).started).toBe(true)
  await vi.waitFor(() => expect(getBatchState()?.status).toBe('completed'))
  expect(vi.mocked(startUserSync).mock.calls).toEqual([
    [1, { source: 'manual', trigger: 'batch', fullSync: true }],
    [3, { source: 'manual', trigger: 'batch', fullSync: true }]
  ])
  vi.mocked(startUserSync).mockReset()
  vi.mocked(startUserSync).mockResolvedValue({ status: 'completed', downloaded: 1, skipped: 0 })
  expect(startBatch([1]).started).toBe(true)
  await vi.waitFor(() => expect(getBatchState()?.status).toBe('completed'))
  expect(vi.mocked(startUserSync)).toHaveBeenLastCalledWith(1, {
    source: 'manual',
    trigger: 'batch',
    fullSync: false
  })
})
