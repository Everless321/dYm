import { describe, expect, it } from 'vitest'
import {
  canStopBatch,
  clearStoppingForState,
  isStoppingBatch,
  stopOutcomeMessage
} from './batch-stop'

const running = (batchId: string) => ({ batchId, status: 'running' })

describe('批量同步停止状态', () => {
  it('只在当前批次运行且未在停止中时允许停止', () => {
    expect(canStopBatch(null, null)).toBe(false)
    expect(canStopBatch({ batchId: 'b1', status: 'completed' }, null)).toBe(false)
    expect(canStopBatch({ batchId: 'b1', status: 'stopped' }, null)).toBe(false)
    expect(canStopBatch({ batchId: '', status: 'running' }, null)).toBe(false)
    expect(canStopBatch(running('b1'), null)).toBe(true)
    expect(canStopBatch(running('b1'), 'b1')).toBe(false)
    expect(canStopBatch(running('b2'), 'b1')).toBe(true)
  })

  it('停止中标记不会串到另一批', () => {
    expect(isStoppingBatch(running('b1'), 'b1')).toBe(true)
    expect(isStoppingBatch(running('b2'), 'b1')).toBe(false)
    expect(isStoppingBatch({ batchId: 'b1', status: 'stopped' }, 'b1')).toBe(false)
    expect(isStoppingBatch(null, 'b1')).toBe(false)
  })

  it('换批、收敛或清空状态时清掉旧停止等待标记', () => {
    expect(clearStoppingForState(running('b1'), 'b1')).toBe('b1')
    expect(clearStoppingForState(running('b2'), 'b1')).toBeNull()
    expect(clearStoppingForState({ batchId: 'b1', status: 'stopped' }, 'b1')).toBeNull()
    expect(clearStoppingForState({ batchId: 'b1', status: 'completed' }, 'b1')).toBeNull()
    expect(clearStoppingForState(null, 'b1')).toBeNull()
    expect(clearStoppingForState(running('b1'), null)).toBeNull()
  })

  it('停止回执未生效时给出原因，成功时不再提示', () => {
    expect(stopOutcomeMessage({ stopped: true })).toBeNull()
    expect(stopOutcomeMessage({ stopped: false, reason: '批次已变化' })).toBe('批次已变化')
    expect(stopOutcomeMessage({ stopped: false })).toBe('批量同步状态已变化')
  })
})
