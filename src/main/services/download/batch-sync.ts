import { BrowserWindow } from 'electron'
import { getUserById } from '../../database'
import { isUserSyncing, startUserSync } from './syncer'

let batch: BatchSyncProgress | null = null

export function getBatchState(): BatchSyncProgress | null {
  return batch && { ...batch }
}

function publish(state: BatchSyncProgress): void {
  batch = state
  for (const win of BrowserWindow.getAllWindows()) {
    try {
      if (!win.isDestroyed()) win.webContents.send('sync:batchProgress', { ...state })
    } catch {
      // 窗口可能刚关闭，不中断正在执行的批次。
    }
  }
}

export function startBatch(
  input: unknown,
  options?: { fullSync?: boolean }
): BatchSyncStartResult {
  if (!Array.isArray(input) || input.some((id) => !Number.isSafeInteger(id) || id <= 0))
    throw new Error('创作者列表无效')
  if (batch?.status === 'running')
    return { started: false, total: batch.total, skippedRunning: 0, reason: '已有批量同步正在执行' }
  const ids = [...new Set<number>(input)]
  const queue = ids.filter((id) => !isUserSyncing(id))
  const skippedRunning = ids.length - queue.length
  const total = ids.length
  const fullSync = options?.fullSync === true
  if (!queue.length)
    return {
      started: false,
      total,
      skippedRunning,
      reason: total ? '所选创作者均在同步中' : '没有符合条件的创作者'
    }
  const state: BatchSyncProgress = {
    status: 'running',
    total,
    processed: skippedRunning,
    succeeded: 0,
    failed: 0,
    skipped: skippedRunning,
    currentUserId: null,
    currentNickname: '',
    startedAt: Date.now()
  }
  publish(state)
  void run(queue, state, fullSync)
  return { started: true, total, skippedRunning }
}

async function run(ids: number[], state: BatchSyncProgress, fullSync: boolean): Promise<void> {
  for (const id of ids) {
    try {
      const user = getUserById(id)
      if (!user || isUserSyncing(id)) {
        state.skipped++
        continue
      }
      state.currentUserId = id
      state.currentNickname = user.nickname
      publish(state)
      const result = await startUserSync(id, { source: 'manual', trigger: 'batch', fullSync })
      if (result.status === 'completed') state.succeeded++
      else if (result.status === 'cancelled') state.skipped++
      else state.failed++
    } catch {
      state.failed++
    } finally {
      state.processed++
      state.currentUserId = null
      state.currentNickname = ''
      publish(state)
    }
  }
  state.status = 'completed'
  publish(state)
}
