import { afterEach, expect, it, vi } from 'vitest'
import { createPlayerChromeController } from './player-chrome'
afterEach(() => {
  vi.useRealTimers()
})
it('最后一次移动后恰好两秒隐藏，操作期间保持显示，退出和卸载均取消计时', () => {
  vi.useFakeTimers()
  const hide = vi.fn(),
    show = vi.fn()
  const c = createPlayerChromeController({ onHide: hide, onShow: show })
  c.enterFullscreen()
  vi.advanceTimersByTime(1800)
  c.pointerMove()
  vi.advanceTimersByTime(1999)
  expect(hide).not.toHaveBeenCalled()
  vi.advanceTimersByTime(1)
  expect(hide).toHaveBeenCalledOnce()
  c.pointerMove()
  expect(show).toHaveBeenCalledOnce()
  for (const action of ['seek', 'volume', 'menu', 'pointer'] as const) {
    c.setBlocker(action, true)
    vi.advanceTimersByTime(2500)
    expect(c.isChromeHidden()).toBe(false)
    c.setBlocker(action, false)
  }
  c.exitFullscreen()
  vi.advanceTimersByTime(2000)
  expect(hide).toHaveBeenCalledOnce()
  c.enterFullscreen()
  c.dispose()
  expect(vi.getTimerCount()).toBe(0)
})
