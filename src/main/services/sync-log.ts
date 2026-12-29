import { app, BrowserWindow } from 'electron'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs'
import { dirname, join } from 'path'

/** 同步日志范围：task=下载任务，user=作者同步，system=系统事件 */
export type SyncLogScope = 'task' | 'user' | 'system'
export type SyncLogLevel = 'info' | 'success' | 'warn' | 'error'
export type SyncLogSource = 'manual' | 'schedule' | 'batch' | 'sync'

export interface SyncLogCounts {
  /** 本次成功下载数 */
  success?: number
  /** 失败数 */
  failed?: number
  /** 跳过数（已下载 / 只能试看等） */
  skipped?: number
  /** 本次已获取 / 已列举的作品数 */
  fetched?: number
  /** 可选：本次目标总数 */
  total?: number
}

export interface SyncLogInput {
  scope: SyncLogScope
  level: SyncLogLevel
  stage: string
  message: string
  taskId?: number
  taskName?: string
  userId?: number
  userNickname?: string
  source?: SyncLogSource
  counts?: SyncLogCounts
}

export interface SyncLogEntry extends SyncLogInput {
  id: string
  timestamp: number
}

export interface SyncLogFilter {
  scope?: SyncLogScope
  taskId?: number
  userId?: number
  /** 最多返回最近多少条，默认全部（上限 MAX_SYNC_LOGS） */
  limit?: number
}

/** 持久化上限：重启后只保留最近这么多条 */
export const MAX_SYNC_LOGS = 500
/** 单条消息最大长度，超出截断 */
export const MAX_SYNC_LOG_MESSAGE_LENGTH = 400

const LOG_FILE_NAME = 'sync-logs.json'

let entries: SyncLogEntry[] = []
let loaded = false
let idSeq = 0

function getLogFilePath(): string {
  return join(app.getPath('userData'), LOG_FILE_NAME)
}

/** 把消息里的凭据、URL 参数、绝对路径等敏感片段打码（写入端已注意，这里兜底） */
export function sanitizeSyncLogText(
  input: string,
  maxLength = MAX_SYNC_LOG_MESSAGE_LENGTH
): string {
  if (typeof input !== 'string') return ''
  let text = input
  // URL：只保留协议和主机，去掉 query / fragment 及凭据
  text = text.replace(/\bhttps?:\/\/[^\s，,；;）)\]]+/gi, (raw) => {
    const match = /^(https?:\/\/[^/?#\s]+)/i.exec(raw)
    if (!match) return '[链接已隐藏]'
    return `${match[1]}/…`
  })
  // URL 内嵌 user:pass@
  text = text.replace(/\/\/[^\s/@]+:[^\s/@]+@/g, '//[已隐藏]@')
  text = text.replace(/\b(authorization|cookie)\s*:\s*[^\r\n]*/gi, '$1=[已隐藏]')
  // key=value / key: value 形式的凭据
  text = text.replace(
    /\b(cookie|token|authorization|password|passwd|secret|sessionid|session_id|sign|signature|api[_-]?key|access[_-]?key)\s*[:=]\s*[^\s,;，；]+/gi,
    (_m, key: string) => `${key}=[已隐藏]`
  )
  // JWT
  text = text.replace(/\b[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, '[已隐藏]')
  // 长串密钥 / 哈希 / token
  text = text.replace(/\b(?:[A-Za-z0-9_-]{32,}|[0-9a-fA-F]{24,})\b/g, '[已隐藏]')
  // Windows 绝对路径（保留盘符与结尾，打码中间）
  text = text.replace(/\b[A-Za-z]:\\[^\s，,；;）)\]'"]+/g, '[路径已隐藏]')
  // POSIX 绝对路径（/Users、/home、/root、/tmp 等）
  text = text.replace(/\/(?:Users|home|root|tmp)\/[^\s，,；;）)\]'"]+/g, '[路径已隐藏]')
  if (text.length > maxLength) {
    text = `${text.slice(0, maxLength)}…`
  }
  return text
}

function sanitizeShortText(input: unknown, maxLength = 120): string | undefined {
  if (typeof input !== 'string') return undefined
  const trimmed = input.trim()
  if (!trimmed) return undefined
  return sanitizeSyncLogText(trimmed, maxLength)
}

function sanitizeCounts(counts: unknown): SyncLogCounts | undefined {
  if (!counts || typeof counts !== 'object') return undefined
  const raw = counts as Record<string, unknown>
  const out: SyncLogCounts = {}
  for (const key of ['success', 'failed', 'skipped', 'fetched', 'total'] as const) {
    const value = raw[key]
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
      out[key] = Math.floor(value)
    }
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function normalizeEntry(item: unknown): SyncLogEntry | null {
  if (!item || typeof item !== 'object') return null
  const raw = item as Record<string, unknown>
  if (typeof raw.message !== 'string' || typeof raw.stage !== 'string') return null
  const scope: SyncLogScope =
    raw.scope === 'task' || raw.scope === 'user' || raw.scope === 'system' ? raw.scope : 'system'
  const level: SyncLogLevel =
    raw.level === 'success' || raw.level === 'warn' || raw.level === 'error' ? raw.level : 'info'
  const entry: SyncLogEntry = {
    id: typeof raw.id === 'string' ? raw.id : `log-${String(raw.timestamp ?? Date.now())}`,
    timestamp: typeof raw.timestamp === 'number' ? raw.timestamp : Date.now(),
    scope,
    level,
    stage: raw.stage,
    message: sanitizeSyncLogText(raw.message)
  }
  if (typeof raw.taskId === 'number') entry.taskId = raw.taskId
  if (typeof raw.userId === 'number') entry.userId = raw.userId
  const taskName = sanitizeShortText(raw.taskName)
  if (taskName) entry.taskName = taskName
  const nickname = sanitizeShortText(raw.userNickname)
  if (nickname) entry.userNickname = nickname
  if (
    raw.source === 'manual' ||
    raw.source === 'schedule' ||
    raw.source === 'batch' ||
    raw.source === 'sync'
  ) {
    entry.source = raw.source
  }
  const counts = sanitizeCounts(raw.counts)
  if (counts) entry.counts = counts
  return entry
}

function ensureLoaded(): void {
  if (loaded) return
  loaded = true
  try {
    const raw = readFileSync(getLogFilePath(), 'utf8')
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return
    const normalized = parsed
      .map((item) => normalizeEntry(item))
      .filter((item): item is SyncLogEntry => item !== null)
    entries = normalized.slice(-MAX_SYNC_LOGS)
  } catch {
    // 首次启动或文件损坏：按空日志处理，不阻塞主流程
    entries = []
  }
}

function persist(): void {
  try {
    const file = getLogFilePath()
    mkdirSync(dirname(file), { recursive: true })
    const tmp = `${file}.tmp`
    writeFileSync(tmp, JSON.stringify(entries), 'utf8')
    renameSync(tmp, file)
  } catch (error) {
    console.error('[SyncLog] 写入日志失败:', (error as Error).message)
  }
}

function broadcast(entry: SyncLogEntry): void {
  try {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send('syncLog:new', entry)
    }
  } catch (error) {
    console.error('[SyncLog] 广播日志失败:', (error as Error).message)
  }
}

/** 写入一条同步日志：统一脱敏、截断、限量落盘并广播给渲染层，不向外抛异常 */
export function emitSyncLog(input: SyncLogInput): SyncLogEntry {
  ensureLoaded()
  const now = Date.now()
  idSeq += 1
  const scope: SyncLogScope =
    input.scope === 'task' || input.scope === 'user' || input.scope === 'system'
      ? input.scope
      : 'system'
  const level: SyncLogLevel =
    input.level === 'success' || input.level === 'warn' || input.level === 'error'
      ? input.level
      : 'info'
  const entry: SyncLogEntry = {
    id: `${now.toString(36)}-${idSeq.toString(36)}`,
    timestamp: now,
    scope,
    level,
    stage: sanitizeShortText(input.stage, 60) ?? 'unknown',
    message: sanitizeSyncLogText(typeof input.message === 'string' ? input.message : '')
  }
  if (typeof input.taskId === 'number') entry.taskId = input.taskId
  if (typeof input.userId === 'number') entry.userId = input.userId
  const taskName = sanitizeShortText(input.taskName)
  if (taskName) entry.taskName = taskName
  const nickname = sanitizeShortText(input.userNickname)
  if (nickname) entry.userNickname = nickname
  if (input.source) entry.source = input.source
  const counts = sanitizeCounts(input.counts)
  if (counts) entry.counts = counts

  entries.push(entry)
  if (entries.length > MAX_SYNC_LOGS) {
    entries = entries.slice(-MAX_SYNC_LOGS)
  }
  persist()
  broadcast(entry)
  return { ...entry }
}

/** 读取最近的同步日志（按时间升序，最后一条最新），可按范围 / 任务 / 作者筛选 */
export function getSyncLogs(filter: SyncLogFilter = {}): SyncLogEntry[] {
  ensureLoaded()
  let result = entries
  if (filter.scope) result = result.filter((entry) => entry.scope === filter.scope)
  if (typeof filter.taskId === 'number') {
    result = result.filter((entry) => entry.taskId === filter.taskId)
  }
  if (typeof filter.userId === 'number') {
    result = result.filter((entry) => entry.userId === filter.userId)
  }
  const limit =
    typeof filter.limit === 'number' && Number.isFinite(filter.limit)
      ? Math.min(MAX_SYNC_LOGS, Math.max(1, Math.floor(filter.limit)))
      : MAX_SYNC_LOGS
  return result.slice(-limit).map((entry) => ({ ...entry }))
}

/** 仅供测试：清空内存缓存并重新从磁盘加载 */
export function resetSyncLogStoreForTests(): void {
  entries = []
  loaded = false
  idSeq = 0
}
