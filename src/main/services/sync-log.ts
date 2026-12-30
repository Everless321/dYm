import { app, BrowserWindow } from 'electron'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs'
import { mkdir, rename, unlink, writeFile } from 'fs/promises'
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
  /** 通用目标名（如脚本名），用于系统类日志 */
  targetName?: string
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

/**
 * 原版调度器 / 自动同步日志的兼容视图。
 * scheduler:getLogs 与 /logs 页面直接读取统一日志源后映射成这个结构。
 */
export interface SchedulerLog {
  id?: string
  timestamp: number
  level: 'info' | 'warn' | 'error'
  message: string
  type: 'user' | 'task' | 'system'
  targetName?: string
}

/** 持久化上限：重启后只保留最近这么多条 */
export const MAX_SYNC_LOGS = 500
/** 单条消息最大长度，超出截断 */
export const MAX_SYNC_LOG_MESSAGE_LENGTH = 400
/** 统一日志目录（放在 <userData>/logs 下，与主进程日志同目录） */
export const ACTIVITY_LOG_DIR = 'logs'
/** 统一日志文件名：调度日志与任务/作者同步日志共用这一份权威记录 */
export const ACTIVITY_LOG_FILE_NAME = 'activity.json'
/** 旧版独立日志文件：只做一次性兼容读取，不再写入 */
export const LEGACY_SYNC_LOG_FILE_NAME = 'sync-logs.json'
/** 批量异步刷盘的防抖间隔 */
export const SYNC_LOG_FLUSH_DELAY_MS = 300

let entries: SyncLogEntry[] = []
let loaded = false
let idSeq = 0
let dirty = false
let closed = false
let writeEpoch = 0
let flushTimer: ReturnType<typeof setTimeout> | null = null
let pendingFlush: Promise<void> | null = null
let exitHookRegistered = false

function getLogFilePath(): string {
  return join(app.getPath('userData'), ACTIVITY_LOG_DIR, ACTIVITY_LOG_FILE_NAME)
}

function getLegacyLogFilePath(): string {
  return join(app.getPath('userData'), LEGACY_SYNC_LOG_FILE_NAME)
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
  const targetName = sanitizeShortText(raw.targetName)
  if (targetName) entry.targetName = targetName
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

function parseLogFile(file: string): SyncLogEntry[] | null {
  try {
    const raw = readFileSync(file, 'utf8')
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return null
    return parsed
      .map((item) => normalizeEntry(item))
      .filter((item): item is SyncLogEntry => item !== null)
  } catch {
    return null
  }
}

function registerExitHook(): void {
  if (exitHookRegistered) return
  exitHookRegistered = true
  try {
    if (typeof app.on === 'function') {
      app.on('will-quit', () => {
        closed = true
        flushSyncLogsNow()
      })
    }
  } catch {
    // 没有 app 事件的运行环境忽略退出钩子
  }
  try {
    // 进程退出前最后同步写一次：迟到的异步写盘若覆盖了最终快照，这里再校正
    process.on('exit', () => {
      closed = true
      if (dirty || pendingFlush) flushSyncLogsNow()
    })
  } catch {
    // 忽略
  }
}

function ensureLoaded(): void {
  if (loaded) return
  loaded = true
  registerExitHook()
  // 统一文件一旦存在就以它为准：即使被清空或损坏，也不回灌旧文件，避免重启后重复导入
  let currentFileExists = false
  try {
    currentFileExists = existsSync(getLogFilePath())
  } catch {
    currentFileExists = false
  }
  if (currentFileExists) {
    const current = parseLogFile(getLogFilePath())
    entries = current ? current.slice(-MAX_SYNC_LOGS) : []
    return
  }
  // 首次升级：兼容读取旧版独立 sync-logs.json，一次性迁移到统一文件后不再读它
  const legacy = parseLogFile(getLegacyLogFilePath())
  if (legacy && legacy.length > 0) {
    entries = legacy.slice(-MAX_SYNC_LOGS)
    writeSnapshotSync()
  } else {
    entries = []
  }
}

/** 同步写盘（迁移与退出收尾用）：原子替换，并把在途的旧异步写作废 */
function writeSnapshotSync(): boolean {
  try {
    const file = getLogFilePath()
    mkdirSync(dirname(file), { recursive: true })
    const tmp = `${file}.${writeEpoch}.sync.tmp`
    writeFileSync(tmp, JSON.stringify(entries), 'utf8')
    renameSync(tmp, file)
    dirty = false
    return true
  } catch (error) {
    console.error('[SyncLog] 写入日志失败:', (error as Error).message)
    return false
  }
}

/** 同步收尾：退出时把当前快照立即写入磁盘，并让在途的旧异步写失效 */
export function flushSyncLogsNow(): void {
  if (flushTimer) {
    clearTimeout(flushTimer)
    flushTimer = null
  }
  writeEpoch += 1
  writeSnapshotSync()
}

function scheduleFlush(): void {
  dirty = true
  if (closed || flushTimer || pendingFlush) return
  flushTimer = setTimeout(() => {
    flushTimer = null
    void runAsyncFlush()
  }, SYNC_LOG_FLUSH_DELAY_MS)
}

async function runAsyncFlush(): Promise<void> {
  if (!dirty || closed) return
  const epoch = ++writeEpoch
  dirty = false
  const body = JSON.stringify(entries)
  const file = getLogFilePath()
  const tmp = `${file}.${epoch}.${process.pid}.tmp`
  let task: Promise<void> | null = null
  task = (async () => {
    try {
      await mkdir(dirname(file), { recursive: true })
      await writeFile(tmp, body, 'utf8')
      if (epoch !== writeEpoch || closed) {
        await unlink(tmp).catch(() => {})
        return
      }
      await rename(tmp, file)
      if (epoch !== writeEpoch) {
        dirty = true
        // 退出时同步收尾之后，迟到的旧异步写盘不能把最新快照盖回去
        if (closed) writeSnapshotSync()
      }
    } catch (error) {
      console.error('[SyncLog] 写入日志失败:', (error as Error).message)
      if (epoch === writeEpoch) dirty = true
      await unlink(tmp).catch(() => {})
    } finally {
      if (task && pendingFlush === task) pendingFlush = null
      if (dirty && !closed) scheduleFlush()
    }
  })()
  pendingFlush = task
  await task
}

/** 立即异步刷盘（合并当前内存快照）；与在途写盘串行，避免旧快照覆盖新快照 */
export async function flushSyncLogs(): Promise<void> {
  if (flushTimer) {
    clearTimeout(flushTimer)
    flushTimer = null
  }
  dirty = true
  while (pendingFlush) {
    await pendingFlush.catch(() => {})
  }
  if (closed) return
  await runAsyncFlush()
}

/** 把统一条目映射成原版 SchedulerLog 视图 */
export function toSchedulerLog(entry: SyncLogEntry): SchedulerLog {
  const log: SchedulerLog = {
    id: entry.id,
    timestamp: entry.timestamp,
    level: entry.level === 'error' ? 'error' : entry.level === 'warn' ? 'warn' : 'info',
    message: entry.message,
    type: entry.scope
  }
  const targetName = entry.taskName ?? entry.userNickname ?? entry.targetName
  if (targetName) log.targetName = targetName
  return log
}

function broadcast(entry: SyncLogEntry): void {
  try {
    const schedulerLog = toSchedulerLog(entry)
    for (const win of BrowserWindow.getAllWindows()) {
      if (win.isDestroyed()) continue
      // 每个页面只订阅自己的通道：任务页听 syncLog:new，/logs 与仪表盘听 scheduler:log
      win.webContents.send('syncLog:new', entry)
      win.webContents.send('scheduler:log', schedulerLog)
    }
  } catch (error) {
    console.error('[SyncLog] 广播日志失败:', (error as Error).message)
  }
}

/** 写入一条同步日志：统一脱敏、截断、限量，批量异步落盘并广播，不向外抛异常 */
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
  const targetName = sanitizeShortText(input.targetName)
  if (targetName) entry.targetName = targetName
  if (input.source) entry.source = input.source
  const counts = sanitizeCounts(input.counts)
  if (counts) entry.counts = counts

  entries.push(entry)
  if (entries.length > MAX_SYNC_LOGS) {
    entries = entries.slice(-MAX_SYNC_LOGS)
  }
  scheduleFlush()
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

/** 原版 scheduler:getLogs 的视图：读取统一日志源，按最新在前返回 */
export function getSchedulerLogs(): SchedulerLog[] {
  ensureLoaded()
  return entries
    .slice()
    .reverse()
    .map((entry) => toSchedulerLog(entry))
}

/** 清空统一日志源（/logs 的「清空日志」与任务页共享同一份记录） */
export function clearSyncLogs(): void {
  ensureLoaded()
  entries = []
  writeEpoch += 1
  if (flushTimer) {
    clearTimeout(flushTimer)
    flushTimer = null
  }
  dirty = true
  if (!closed) scheduleFlush()
}

/** 原版 scheduler:clearLogs：清空统一日志源 */
export function clearSchedulerLogs(): void {
  clearSyncLogs()
}

/** 仅供测试：清空内存缓存并重新从磁盘加载 */
export function resetSyncLogStoreForTests(): void {
  if (flushTimer) {
    clearTimeout(flushTimer)
    flushTimer = null
  }
  writeEpoch += 1
  entries = []
  loaded = false
  idSeq = 0
  dirty = false
  closed = false
  pendingFlush = null
}