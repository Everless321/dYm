import { afterEach, expect, it, vi } from 'vitest'

vi.mock('node-cron', () => ({
  default: { schedule: vi.fn(), validate: vi.fn(() => false) }
}))
vi.mock('../database', () => ({
  getSetting: (key: string) =>
    key === 'schedule_sync_concurrency' ? '1' : key === 'schedule_sync_gap_seconds' ? '0' : null,
  getAutoSyncUsers: vi.fn(() => []),
  getAutoSyncTasks: vi.fn(() => []),
  getLiveRecordUsers: vi.fn(() => []),
  getScriptSchedules: vi.fn(() => []),
  getScriptSchedule: vi.fn(),
  getUserById: vi.fn(),
  getTaskById: vi.fn(),
  updateTaskLastSyncAt: vi.fn()
}))
vi.mock('./app-events', () => ({
  appEvents: { on: vi.fn(), off: vi.fn(), emit: vi.fn() }
}))
vi.mock('./download/syncer', () => ({
  startUserSync: vi.fn(),
  isUserSyncing: vi.fn(() => false),
  stopUserSync: vi.fn()
}))
vi.mock('./download/downloader', () => ({
  startDownloadTask: vi.fn(),
  isTaskRunning: vi.fn(() => false),
  stopDownloadTask: vi.fn()
}))
vi.mock('./users/add', () => ({ addUserByUrl: vi.fn() }))
vi.mock('./download/collect-sync', () => ({
  isCollectSyncEnabled: vi.fn(() => false),
  getCollectCron: vi.fn(() => ''),
  listCollectedItems: vi.fn(() => []),
  ackCollectedItems: vi.fn()
}))
vi.mock('./live/recorder', () => ({
  checkAndRecordUser: vi.fn(),
  isRecordingLive: vi.fn(() => false),
  stopLiveRecording: vi.fn()
}))
vi.mock('./scripts/runner', () => ({ runScript: vi.fn(), isScriptRunning: vi.fn(() => false) }))
vi.mock('./scripts/loader', () => ({ getScriptName: vi.fn((id: string) => id) }))
vi.mock('./sync-log', () => ({
  emitSyncLog: vi.fn(),
  clearSchedulerLogs: vi.fn(),
  getSchedulerLogs: vi.fn(() => [])
}))
vi.mock('electron', () => ({ BrowserWindow: { getAllWindows: () => [] } }))

import { stopScheduler } from './scheduler'
import { userSyncQueue } from './download/shared-sync-queue'

afterEach(() => {
  userSyncQueue.clear()
})

it('stopScheduler 只取消 schedule 归属排队，手动批次的等待作者保留并继续执行', async () => {
  const started: number[] = []
  const finishers = new Map<number, () => void>()
  let releaseBlocker: () => void = () => undefined
  const task = (
    userId: number,
    owner: string
  ): { userId: number; owner: string; run: () => Promise<void> } => ({
    userId,
    owner,
    run: () =>
      new Promise<void>((resolve) => {
        started.push(userId)
        if (userId === 9) releaseBlocker = resolve
        else finishers.set(userId, resolve)
      })
  })

  expect(userSyncQueue.enqueue(task(9, 'schedule'))).toBe(true)
  expect(userSyncQueue.enqueue(task(10, 'schedule'))).toBe(true)
  expect(userSyncQueue.enqueue(task(1, 'batch-manual'))).toBe(true)
  expect(started).toEqual([9])

  stopScheduler()

  expect(userSyncQueue.isPending(10)).toBe(false)
  expect(userSyncQueue.isPending(1)).toBe(true)
  expect(userSyncQueue.isActive(9)).toBe(true)

  releaseBlocker()
  await vi.waitFor(() => expect(started).toEqual([9, 1]))
  finishers.get(1)?.()
  await vi.waitFor(() => expect(userSyncQueue.isActive(1)).toBe(false))
})
