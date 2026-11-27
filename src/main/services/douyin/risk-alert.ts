import { BrowserWindow } from 'electron'

export interface DouyinRiskStatus {
  count: number
  lastAt: number | null
  lastReason: string | null
}

let riskCount = 0
let lastAt: number | null = null
let lastReason: string | null = null

export function getDouyinRiskStatus(): DouyinRiskStatus {
  return { count: riskCount, lastAt, lastReason }
}

function broadcast(): void {
  const status = getDouyinRiskStatus()
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      win.webContents.send('douyin:risk-updated', status)
    }
  }
}

/** 记录一次抖音风控/会话异常并通知渲染进程 */
export function recordDouyinRisk(reason: string): DouyinRiskStatus {
  riskCount += 1
  lastAt = Date.now()
  lastReason = reason
  broadcast()
  return getDouyinRiskStatus()
}

/** 清空当前风控提醒计数（重新登录/浏览器复位/手动清除时调用） */
export function clearDouyinRisk(): DouyinRiskStatus {
  if (riskCount === 0 && lastAt === null && lastReason === null) {
    return getDouyinRiskStatus()
  }
  riskCount = 0
  lastAt = null
  lastReason = null
  broadcast()
  return getDouyinRiskStatus()
}
