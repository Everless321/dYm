import { getSetting } from '../../database'
import { SyncQueue } from '../sync-queue'

/** 定时同步任务的队列归属；批次用各自 batchId，互不影响 */
export const SCHEDULE_SYNC_OWNER = 'schedule'

const DEFAULT_SCHEDULE_CONCURRENCY = 1
const MAX_SCHEDULE_CONCURRENCY = 5
const DEFAULT_SCHEDULE_GAP_SECONDS = 15
const MAX_SCHEDULE_GAP_SECONDS = 600

function readIntSetting(key: string, fallback: number, min: number, max: number): number {
  const raw = getSetting(key)
  if (raw === null || raw.trim() === '') return fallback
  const n = Math.trunc(Number(raw))
  return Number.isFinite(n) ? Math.min(Math.max(n, min), max) : fallback
}

/**
 * 定时同步与批量同步共享的全局队列。
 * 并发与间隔沿用定时同步设置；同一作者在排队或执行中只保留一个任务。
 */
export const userSyncQueue = new SyncQueue({
  concurrency: () =>
    readIntSetting(
      'schedule_sync_concurrency',
      DEFAULT_SCHEDULE_CONCURRENCY,
      1,
      MAX_SCHEDULE_CONCURRENCY
    ),
  gapMs: () =>
    readIntSetting(
      'schedule_sync_gap_seconds',
      DEFAULT_SCHEDULE_GAP_SECONDS,
      0,
      MAX_SCHEDULE_GAP_SECONDS
    ) * 1000
})
