export interface BatchStopState {
  batchId?: string | null
  status: string
}

export interface BatchStopResult {
  stopped: boolean
  batchId?: string
  reason?: string
}

/** 只有当前页面拿到的批次仍在运行、且没有在等这一批的停止回执时，才允许点停止。 */
export function canStopBatch(
  state: BatchStopState | null | undefined,
  stoppingBatchId: string | null
): boolean {
  return !!state && state.status === 'running' && !!state.batchId && state.batchId !== stoppingBatchId
}

/** 正在停止的提示只属于发起停止时的那一批，换批次后必须立刻归零。 */
export function isStoppingBatch(
  state: BatchStopState | null | undefined,
  stoppingBatchId: string | null
): boolean {
  return !!state && state.status === 'running' && !!state.batchId && state.batchId === stoppingBatchId
}

/** 批次状态变化（收敛、换批）后清掉旧的停止等待标记，防止锁住新批次。 */
export function clearStoppingForState(
  state: BatchStopState | null | undefined,
  stoppingBatchId: string | null
): string | null {
  if (!stoppingBatchId) return null
  if (!state || state.status !== 'running' || state.batchId !== stoppingBatchId) return null
  return stoppingBatchId
}

/** 停止回执未生效时的提示文案；生效时返回 null。 */
export function stopOutcomeMessage(result: BatchStopResult): string | null {
  if (result.stopped) return null
  return result.reason || '批量同步状态已变化'
}
