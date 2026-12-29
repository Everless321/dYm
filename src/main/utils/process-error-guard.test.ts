import { EventEmitter } from 'events'
import { describe, expect, it, vi } from 'vitest'
import { installProcessErrorGuards } from './process-error-guard'

describe('installProcessErrorGuards', () => {
  it('捕获 uncaughtException 与 unhandledRejection 并记录日志而不抛出', () => {
    const fakeProcess = new EventEmitter()
    const log = vi.fn()
    const uninstall = installProcessErrorGuards(fakeProcess, log)

    const err = new Error('net::ERR_HTTP2_PROTOCOL_ERROR')
    expect(() => fakeProcess.emit('uncaughtException', err, 'uncaughtException')).not.toThrow()
    expect(() => fakeProcess.emit('unhandledRejection', err)).not.toThrow()

    expect(fakeProcess.listenerCount('uncaughtException')).toBe(1)
    expect(fakeProcess.listenerCount('unhandledRejection')).toBe(1)
    expect(log).toHaveBeenCalledTimes(2)
    expect(log).toHaveBeenNthCalledWith(1, '[Process] 未捕获异常:', 'uncaughtException', err)
    expect(log).toHaveBeenNthCalledWith(2, '[Process] 未处理的 Promise 拒绝:', err)

    uninstall()
    expect(fakeProcess.listenerCount('uncaughtException')).toBe(0)
    expect(fakeProcess.listenerCount('unhandledRejection')).toBe(0)
  })
})
