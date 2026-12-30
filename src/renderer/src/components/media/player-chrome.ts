export const CHROME_HIDE_DELAY_MS = 2000

export type ChromeBlocker = 'playback' | 'hover' | 'pointer' | 'seek' | 'volume' | 'menu'

export interface PlayerChromeCallbacks {
  onHide: () => void
  onShow: () => void
  delayMs?: number
}

export interface PlayerChromeController {
  /** 进入全屏：显示操作层并开始 2 秒静止计时 */
  enterFullscreen: () => void
  /** 退出全屏：立即恢复操作层并清理计时与按住状态 */
  exitFullscreen: () => void
  /** 鼠标移动：立即显示并重新开始 2 秒计时 */
  pointerMove: () => void
  /** 按住 / 拖动期间阻止隐藏；松开后重新开始 2 秒计时 */
  setBlocker: (blocker: ChromeBlocker, active: boolean) => void
  isFullscreen: () => boolean
  isChromeHidden: () => boolean
  dispose: () => void
}

/**
 * 全屏操作层的显隐状态机：只在全屏生效；鼠标静止 CHROME_HIDE_DELAY_MS 后隐藏；
 * 任一 blocker（按住、拖进度、拖音量、倍速菜单）生效期间不隐藏。
 */
export function createPlayerChromeController(
  callbacks: PlayerChromeCallbacks
): PlayerChromeController {
  const delay = callbacks.delayMs ?? CHROME_HIDE_DELAY_MS
  let fullscreen = false
  let hidden = false
  let timer: ReturnType<typeof setTimeout> | null = null
  const blockers = new Set<ChromeBlocker>()

  const clearTimer = (): void => {
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
  }

  const show = (): void => {
    if (!hidden) return
    hidden = false
    callbacks.onShow()
  }

  const hide = (): void => {
    if (!fullscreen || hidden || blockers.size > 0) return
    hidden = true
    callbacks.onHide()
  }

  const schedule = (): void => {
    clearTimer()
    if (!fullscreen || hidden || blockers.size > 0) return
    timer = setTimeout(() => {
      timer = null
      hide()
    }, delay)
  }

  return {
    enterFullscreen(): void {
      if (fullscreen) {
        blockers.clear()
        show()
        schedule()
        return
      }
      fullscreen = true
      blockers.clear()
      show()
      schedule()
    },
    exitFullscreen(): void {
      fullscreen = false
      blockers.clear()
      clearTimer()
      show()
    },
    pointerMove(): void {
      if (!fullscreen) return
      show()
      schedule()
    },
    setBlocker(blocker: ChromeBlocker, active: boolean): void {
      if (active) blockers.add(blocker)
      else blockers.delete(blocker)
      if (!fullscreen) return
      if (active) {
        show()
        clearTimer()
      } else {
        schedule()
      }
    },
    isFullscreen: () => fullscreen,
    isChromeHidden: () => hidden,
    dispose(): void {
      clearTimer()
      blockers.clear()
      fullscreen = false
      hidden = false
    }
  }
}
