import { app } from 'electron'
import { getSetting } from '../database'

/**
 * 匿名使用统计（自建 Umami：https://stats.everless.dev）。
 *
 * - Website ID 是公开标识（会打包进安装包），不是密钥，可直接写死。
 * - 只上报匿名数据：应用版本、操作系统、语言，以及少量功能事件名/计数。
 *   绝不上报 Cookie、下载内容、抖音账号等任何个人或内容数据。
 * - 使用原生 fetch + 超时 + try/catch，彻底避免第三方统计 SDK 抛未捕获异常卡死主进程。
 *
 * 下载相关事件（统一 download_finished，便于对 videos 求和 = 总下载量）：
 * - kind: 'task' | 'sync' | 'single'
 *     task   = 下载任务（手动开始 / 任务 cron）
 *     sync   = 用户同步（手动 / 用户 auto_sync cron / 网页端触发）
 *     single = 单作品/链接下载
 * - source: 'manual' | 'schedule'
 * - videos: 本轮实际新下作品数（跳过已下载的不计入）
 * - status: 'completed' | 'cancelled' | 'failed'
 */

export const UMAMI_ENDPOINT = 'https://stats.everless.dev/api/send'
export const UMAMI_WEBSITE_ID = 'd986a45a-9cba-44ce-b6fe-4fec0f58d8b1'
const UMAMI_HOSTNAME = 'dym.app'
const REQUEST_TIMEOUT_MS = 5000
const TELEMETRY_SETTING = 'telemetry_enabled'

export type TelemetryProps = Record<string, string | number | boolean>

export interface TelemetryEnv {
  version: string
  platform: NodeJS.Platform
  arch: string
  locale: string
  isPackaged: boolean
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

let initialized = false
let cacheToken: string | null = null

export function osNameOf(platform: NodeJS.Platform): string {
  if (platform === 'darwin') return 'macOS'
  if (platform === 'win32') return 'Windows'
  if (platform === 'linux') return 'Linux'
  return platform
}

/**
 * Umami 会过滤无 User-Agent 或疑似爬虫的请求，并按 UA 识别操作系统，
 * 因此构造与真实桌面平台对应的常规浏览器 UA。
 */
export function buildUserAgent(platform: NodeJS.Platform): string {
  if (platform === 'darwin') {
    return 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
  }
  if (platform === 'win32') {
    return 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
  }
  return 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
}

function readRuntimeEnv(): TelemetryEnv {
  let version = '0.0.0'
  let locale = 'zh-CN'
  let isPackaged = false
  try {
    version = app.getVersion()
    locale = app.getLocale() || 'zh-CN'
    isPackaged = app.isPackaged
  } catch {
    // 极端情况下 app 尚未就绪
  }
  return {
    version,
    platform: process.platform,
    arch: process.arch,
    locale,
    isPackaged
  }
}

export async function sendUmamiEvent(
  event: string,
  props: TelemetryProps | undefined,
  env: TelemetryEnv,
  fetchImpl: FetchLike = fetch
): Promise<void> {
  const basePayload = {
    website: UMAMI_WEBSITE_ID,
    hostname: UMAMI_HOSTNAME,
    language: env.locale,
    url: `/app/v${env.version}`,
    title: `dYm ${env.version}`
  }

  const post = async (payload: Record<string, unknown>): Promise<void> => {
    try {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'User-Agent': buildUserAgent(env.platform)
      }
      if (cacheToken) {
        headers['x-umami-cache'] = cacheToken
      }
      const res = await fetchImpl(UMAMI_ENDPOINT, {
        method: 'POST',
        headers,
        body: JSON.stringify({ type: 'event', payload }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
      })
      if (!res.ok) return
      const json = (await res.json().catch(() => null)) as { cache?: unknown } | null
      if (json && typeof json.cache === 'string' && json.cache) {
        cacheToken = json.cache
      }
    } catch {
      // 遥测失败必须静默吞掉，绝不影响主流程
    }
  }

  // Umami 总览页的访客/访问/系统/版本页面统计依赖 pageview（不带 name）；
  // 启动时补发一条 pageview，总览图表与事件列表都能正常统计
  if (event === 'app_started') {
    await post(basePayload)
  }

  const data: TelemetryProps = {
    version: env.version,
    os: osNameOf(env.platform),
    arch: env.arch,
    ...(!env.isPackaged ? { debug: true } : {}),
    ...props
  }

  await post({
    ...basePayload,
    name: event,
    data
  })
}

/** 仅供单测重置内部状态 */
export function _resetTelemetryStateForTest(): void {
  initialized = false
  cacheToken = null
}

/** 是否启用遥测。默认开启（opt-out）：仅当用户显式关闭时为 false。 */
export function isTelemetryEnabled(): boolean {
  return getSetting(TELEMETRY_SETTING) !== 'false'
}

/** 初始化遥测模块。 */
export function initTelemetry(): void {
  initialized = true
}

/** 上报一个事件。未初始化或用户已关闭时静默跳过。 */
export function track(event: string, props?: TelemetryProps): void {
  if (!initialized || !isTelemetryEnabled()) return
  void sendUmamiEvent(event, props, readRuntimeEnv())
}
