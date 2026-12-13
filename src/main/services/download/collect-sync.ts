import { getSetting } from '../../database'

export interface CollectItem {
  aweme_id: string
  action?: number
  aweme_type?: number
  ts?: number
}

export interface CollectAckFailedItem {
  aweme_id: string
  error: string
}

export interface CollectAckResult {
  acked: number
  failed_recorded: number
  dead_lettered: number
  /** 旧版服务端无 /ack 接口（404）时为 true，调用方据此降级不报错 */
  unsupported?: boolean
}

export const DEFAULT_COLLECT_BASE_URL = 'https://dymserver.everless.app'
export const DEFAULT_COLLECT_CRON = '*/30 * * * *'

export function isCollectSyncEnabled(): boolean {
  return getSetting('collect_sync_enabled') === 'true'
}

export function getCollectCron(): string {
  return getSetting('collect_sync_cron') || DEFAULT_COLLECT_CRON
}

function getCollectConfig(): { baseUrl: string; token: string } {
  const baseUrl = (getSetting('collect_sync_base_url') || DEFAULT_COLLECT_BASE_URL).trim()
  const token = (getSetting('collect_sync_token') || '').trim()

  if (!baseUrl) {
    throw new Error('未配置收藏服务器地址')
  }
  if (!token) {
    throw new Error('未配置收藏服务 token')
  }
  return { baseUrl: baseUrl.replace(/\/+$/, ''), token }
}

async function fetchCollectList(endpoint: '/list' | '/pull'): Promise<CollectItem[]> {
  const { baseUrl, token } = getCollectConfig()
  const url = `${baseUrl}${endpoint}?token=${encodeURIComponent(token)}`

  let res: Response
  try {
    // 没有超时的话服务端黑洞一次，collectSyncRunning 就永远不复位，之后每次都「正在进行中，跳过」
    res = await fetch(url, { method: 'GET', signal: AbortSignal.timeout(30_000) })
  } catch (error) {
    throw new Error(`无法连接收藏服务: ${(error as Error).message}`)
  }

  if (res.status === 401) {
    throw new Error('token 无效（401）')
  }
  if (!res.ok) {
    throw new Error(`收藏服务返回 ${res.status}`)
  }

  let data: { ok?: boolean; items?: CollectItem[]; error?: string }
  try {
    data = (await res.json()) as typeof data
  } catch {
    throw new Error(`收藏服务返回了非 JSON 内容（HTTP ${res.status}）`)
  }
  if (!data.ok) {
    throw new Error(data.error || '收藏服务返回失败')
  }

  return Array.isArray(data.items) ? data.items : []
}

/**
 * 只读拉取待处理的收藏队列（`GET {base}/list?token=xxx`），不改变服务端状态。
 * 配合 `ackCollectedItems()` 在每条处理完成后确认，避免中途失败或崩溃导致丢数据。
 */
export async function listCollectedItems(): Promise<CollectItem[]> {
  return fetchCollectList('/list')
}

/**
 * 兼容旧版：拉取并直接标为已拉取（`GET {base}/pull?token=xxx`）。
 */
export async function pullCollectedItems(): Promise<CollectItem[]> {
  return fetchCollectList('/pull')
}

/**
 * 向服务端汇报单条或批量处理结果（`POST {base}/ack`）：
 * - `awemeIds`：处理成功，标为 `pulled`
 * - `failed`：处理失败，累计失败次数，满 `maxAttempts`（默认 3）自动标为 `failed` 停重试
 */
export async function ackCollectedItems(params: {
  awemeIds?: string[]
  failed?: CollectAckFailedItem[]
  maxAttempts?: number
}): Promise<CollectAckResult> {
  const awemeIds = (params.awemeIds || []).map((s) => s.trim()).filter(Boolean)
  const failed = (params.failed || []).filter((f) => f.aweme_id.trim().length > 0)
  if (awemeIds.length === 0 && failed.length === 0) {
    return { acked: 0, failed_recorded: 0, dead_lettered: 0 }
  }

  const { baseUrl, token } = getCollectConfig()
  const url = `${baseUrl}/ack`

  let res: Response
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Collect-Token': token
      },
      body: JSON.stringify({
        aweme_ids: awemeIds,
        failed,
        max_attempts: params.maxAttempts ?? 3
      }),
      signal: AbortSignal.timeout(15_000)
    })
  } catch (error) {
    throw new Error(`确认收藏状态失败: ${(error as Error).message}`)
  }

  if (res.status === 404) {
    return { acked: 0, failed_recorded: 0, dead_lettered: 0, unsupported: true }
  }
  if (res.status === 401) {
    throw new Error('token 无效（401）')
  }
  if (!res.ok) {
    throw new Error(`确认收藏状态返回 ${res.status}`)
  }

  const data = (await res.json()) as {
    ok?: boolean
    acked?: number
    failed_recorded?: number
    dead_lettered?: number
    error?: string
  }
  if (!data.ok) {
    throw new Error(data.error || '确认收藏状态失败')
  }

  return {
    acked: data.acked ?? 0,
    failed_recorded: data.failed_recorded ?? 0,
    dead_lettered: data.dead_lettered ?? 0
  }
}
