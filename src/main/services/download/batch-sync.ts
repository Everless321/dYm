import { BrowserWindow } from 'electron'
import { getUserById } from '../../database'
import { isUserSyncing, startUserSync, stopUserSync } from './syncer'
import { userSyncQueue } from './shared-sync-queue'

let batch: BatchSyncProgress | null = null
let batchSeq = 0

export function getBatchState(): BatchSyncProgress | null {
  return batch && { ...batch }
}

/** 只发布仍归属当前批次的状态；过期批次不得覆盖新批次状态或继续发进度 */
function publish(state: BatchSyncProgress): void {
  if (batch !== state) return
  for (const win of BrowserWindow.getAllWindows()) {
    try {
      if (!win.isDestroyed()) win.webContents.send('sync:batchProgress', { ...state })
    } catch {
      // 窗口可能刚关闭，不中断正在执行的批次。
    }
  }
}

function nextBatchId(): string {
  batchSeq += 1
  return `batch-${Date.now()}-${batchSeq}`
}

function finishIfDone(state: BatchSyncProgress): void {
  if (state.processed < state.total) return
  if (state.status === 'running') state.status = 'completed'
  state.currentUserId = null
  state.currentNickname = ''
  publish(state)
}

function markSkipped(state: BatchSyncProgress): void {
  state.skipped++
  state.processed++
  finishIfDone(state)
}

export function startBatch(input: unknown, options?: { fullSync?: boolean }): BatchSyncStartResult {
  if (!Array.isArray(input) || input.some((id) => !Number.isSafeInteger(id) || id <= 0))
    throw new Error('创作者列表无效')
  if (batch?.status === 'running')
    return {
      started: false,
      batchId: batch.batchId,
      total: batch.total,
      skippedRunning: 0,
      reason: '已有批量同步正在执行'
    }
  const ids = [...new Set<number>(input)]
  if (!ids.length)
    return { started: false, total: 0, skippedRunning: 0, reason: '没有符合条件的创作者' }
  const fullSync = options?.fullSync === true

  // 启动前去重：正在同步/队列执行中或已在共享队列排队的作者不再重复入队
  let skippedRunning = 0
  let skippedQueued = 0
  const queued: number[] = []
  for (const id of ids) {
    if (isUserSyncing(id) || userSyncQueue.isActive(id)) skippedRunning++
    else if (userSyncQueue.isPending(id)) skippedQueued++
    else queued.push(id)
  }
  const initialSkipped = skippedRunning + skippedQueued
  if (!queued.length)
    return {
      started: false,
      total: ids.length,
      skippedRunning: initialSkipped,
      reason: skippedQueued > 0 ? '所选创作者均在同步中或排队中' : '所选创作者均在同步中'
    }

  const batchId = nextBatchId()
  const state: BatchSyncProgress = {
    batchId,
    status: 'running',
    total: ids.length,
    processed: initialSkipped,
    succeeded: 0,
    failed: 0,
    skipped: initialSkipped,
    currentUserId: null,
    currentNickname: '',
    startedAt: Date.now()
  }
  batch = state
  publish(state)

  for (const id of queued) {
    const accepted = userSyncQueue.enqueue({
      userId: id,
      owner: batchId,
      run: () => runOne(id, state, fullSync),
      onCancelled: () => {
        // 排队中被取消（停止整批等）：计为跳过并推进收敛，避免批次挂起
        if (state.status === 'running' || state.status === 'stopped') markSkipped(state)
      }
    })
    if (!accepted) markSkipped(state)
  }
  return { started: true, batchId, total: ids.length, skippedRunning: initialSkipped }
}

async function runOne(id: number, state: BatchSyncProgress, fullSync: boolean): Promise<void> {
  // 停止后已在执行的作者由 stopBatch 中止；此处只处理实际开始的作者
  let user: ReturnType<typeof getUserById>
  try {
    user = getUserById(id)
  } catch {
    state.failed++
    state.processed++
    finishIfDone(state)
    return
  }
  if (!user || isUserSyncing(id)) {
    markSkipped(state)
    return
  }
  state.currentUserId = id
  state.currentNickname = user.nickname
  publish(state)
  try {
    const result = await startUserSync(id, { source: 'manual', trigger: 'batch', fullSync })
    if (result.status === 'completed') state.succeeded++
    else if (result.status === 'cancelled') state.skipped++
    else state.failed++
  } catch {
    state.failed++
  } finally {
    state.processed++
    if (state.currentUserId === id) {
      state.currentUserId = null
      state.currentNickname = ''
    }
    finishIfDone(state)
  }
}

export function stopBatch(batchId: unknown): BatchSyncStopResult {
  if (typeof batchId !== 'string' || !batchId) return { stopped: false, reason: '批次标识无效' }
  if (!batch || batch.batchId !== batchId) return { stopped: false, reason: '批次已变化' }
  if (batch.status !== 'running') return { stopped: false, batchId, reason: '批次已结束' }
  const state = batch
  // 先置停止态：后续取消回调推进计数时不会把批次误判为 completed
  state.status = 'stopped'
  state.currentUserId = null
  state.currentNickname = ''
  // 先移除本批排队任务，避免当前作者结束后队列又启动本批下一个作者
  userSyncQueue.cancelPending(batchId)
  // 再中止本批当前正在执行（并发 > 1 时可能有多个）的作者；其他归属不受影响
  const active = userSyncQueue.getActive(batchId)
  for (const task of active) stopUserSync(task.userId)
  publish(state)
  return { stopped: true, batchId }
}
