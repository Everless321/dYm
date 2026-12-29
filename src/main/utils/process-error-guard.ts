import type { EventEmitter } from 'events'

type ErrorLogger = (...args: unknown[]) => void

/**
 * 兜底捕获主进程未处理异常，避免 Electron 默认弹出同步阻塞的原生报错框（NSAlert），
 * 把无人值守的定时同步和后台队列整机卡死。
 *
 * Electron 内置的 uncaughtException 监听会在 `listenerCount('uncaughtException') > 1`
 * 时自动退让，因此只要我们注册了自己的监听，就不会再弹默认错误框。
 * 启动阶段的致命错误仍由 index.ts 的 bootstrap().catch() 主动弹窗并退出。
 */
export function installProcessErrorGuards(
  target: Pick<EventEmitter, 'on' | 'off'> = process,
  log: ErrorLogger = (...args) => console.error(...args)
): () => void {
  const onUncaughtException = (error: unknown, origin?: string): void => {
    log('[Process] 未捕获异常:', origin ?? 'uncaughtException', error)
  }

  const onUnhandledRejection = (reason: unknown): void => {
    log('[Process] 未处理的 Promise 拒绝:', reason)
  }

  target.on('uncaughtException', onUncaughtException)
  target.on('unhandledRejection', onUnhandledRejection)

  return () => {
    target.off('uncaughtException', onUncaughtException)
    target.off('unhandledRejection', onUnhandledRejection)
  }
}
