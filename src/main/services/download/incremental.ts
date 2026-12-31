import { getDatabase } from '../../database'

export type IncrementalPlatform = 'douyin' | 'bilibili' | 'kuaishou'

export interface IncrementalScanOptions {
  platform: IncrementalPlatform
  secUid: string
  /** 全量同步：绕过提前结束，由调用方翻到自然末尾；默认 false（增量） */
  fullSync?: boolean
  /** 同一创作者下区分不同任务策略，避免互相覆盖；默认 'default'。同步用 'sync'，任务用 `task:<id>` */
  scope?: string
}

export interface IncrementalPageEnd {
  /** 平台已确认没有下一页（自然末尾）。整页处理完后传 true */
  endOfList?: boolean
  /** 本页没有完整处理（限额 / 取消在页中截断）。传 true 后本页不参与边界判定，且本次不能 commit */
  truncated?: boolean
}

export interface IncrementalScan {
  /**
   * 每个实际取回的作品都要调用：在排除本地已有和去重之前，按平台返回顺序。
   * 同一作品重复调用由本模块去重；pinned 传平台置顶标记，置顶作品不参与边界判定和锚点保存。
   */
  visit(id: string, pinned?: boolean): void
  /**
   * 整页处理完后调用。返回 true 表示已到达历史边界、可停止翻页（fullSync 时恒为 false）。
   * 不要在页中因返回值截断本页；commit 仍需另行调用。
   */
  endPage(options?: IncrementalPageEnd): boolean
  /** 本次有失败 / 取消 / 风控 / 截断 / 待下载未成功；调用后 commit 不会再写盘。可重复调用 */
  markIncomplete(reason?: string): void
  /**
   * 仅在无失败、无取消、无截断、所有待下载成功时调用。
   * 只有以下两种完整情况才写盘：自然末尾（endPage 传 endOfList:true），
   * 或增量模式（非 fullSync）下按顺序匹配到历史边界。
   * 写盘使用创建时读到的 revision 做乐观锁；同一 key 被并发更新过时返回 false，不回写旧锚点。
   */
  commit(): boolean
}

const TABLE = 'incremental_sync_state'
/** 跨重启只保留少量有序历史锚点 */
const MAX_ANCHORS = 10
/** 至少在新扫描里按顺序遇到两个此前成功锚点，才认定回到已同步区域（单条已下载不能停） */
const MIN_BOUNDARY_MATCHES = 2
const DEFAULT_SCOPE = 'default'
const PLATFORMS: readonly IncrementalPlatform[] = ['douyin', 'bilibili', 'kuaishou']

function ensureTable(): void {
  const database = getDatabase()
  database.exec(`
    CREATE TABLE IF NOT EXISTS ${TABLE} (
      platform TEXT NOT NULL,
      sec_uid TEXT NOT NULL,
      scope TEXT NOT NULL,
      anchors TEXT NOT NULL,
      revision INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (platform, sec_uid, scope)
    )
  `)
  // 兼容旧版惰性表（没有 revision 列）：补列，已有行按 0 起算
  const columns = database.prepare(`PRAGMA table_info(${TABLE})`).all() as { name: string }[]
  if (!columns.some((column) => column.name === 'revision')) {
    database.exec(`ALTER TABLE ${TABLE} ADD COLUMN revision INTEGER NOT NULL DEFAULT 0`)
  }
}

function sanitizeAnchors(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const result: string[] = []
  const seen = new Set<string>()
  for (const item of value) {
    if (typeof item !== 'string' || !item) continue
    if (seen.has(item)) continue
    seen.add(item)
    result.push(item)
    if (result.length >= MAX_ANCHORS) break
  }
  return result
}

interface StoredState {
  /** null 表示此前没有记录 */
  revision: number | null
  anchors: string[]
}

function readState(platform: IncrementalPlatform, secUid: string, scope: string): StoredState {
  try {
    ensureTable()
    const row = getDatabase()
      .prepare(
        `SELECT anchors, revision FROM ${TABLE} WHERE platform = ? AND sec_uid = ? AND scope = ?`
      )
      .get(platform, secUid, scope) as { anchors?: string; revision?: number } | undefined
    if (!row) return { revision: null, anchors: [] }
    let anchors: string[] = []
    try {
      anchors = sanitizeAnchors(row.anchors ? JSON.parse(row.anchors) : [])
    } catch {
      anchors = []
    }
    return { revision: Number(row.revision) || 0, anchors }
  } catch (error) {
    // 状态损坏或读不出来时按「没有可靠锚点」处理：保守走完整扫描，不冒险提前结束
    console.warn('[Incremental] 读取增量锚点失败，本次按无锚点处理:', error)
    return { revision: null, anchors: [] }
  }
}

/** 乐观锁写盘：创建时读到的 revision 已被别的写入推进时放弃，避免旧锚点覆盖新状态 */
function writeAnchors(
  platform: IncrementalPlatform,
  secUid: string,
  scope: string,
  anchors: string[],
  expectedRevision: number | null
): boolean {
  try {
    ensureTable()
    const database = getDatabase()
    const now = Date.now()
    if (expectedRevision === null) {
      const result = database
        .prepare(
          `INSERT OR IGNORE INTO ${TABLE} (platform, sec_uid, scope, anchors, revision, updated_at)
           VALUES (?, ?, ?, ?, 0, ?)`
        )
        .run(platform, secUid, scope, JSON.stringify(anchors), now)
      return Number(result.changes) === 1
    }
    const result = database
      .prepare(
        `UPDATE ${TABLE} SET anchors = ?, revision = ?, updated_at = ?
         WHERE platform = ? AND sec_uid = ? AND scope = ? AND revision = ?`
      )
      .run(
        JSON.stringify(anchors),
        expectedRevision + 1,
        now,
        platform,
        secUid,
        scope,
        expectedRevision
      )
    return Number(result.changes) === 1
  } catch (error) {
    // 写失败保留旧状态，下次同步按旧锚点重试；不当作成功
    console.error('[Incremental] 写入增量锚点失败，保留旧状态:', error)
    return false
  }
}

export function createIncrementalScan(options: IncrementalScanOptions): IncrementalScan {
  if (!options || !PLATFORMS.includes(options.platform)) {
    throw new Error('增量同步平台无效')
  }
  const platform = options.platform
  const secUid = typeof options.secUid === 'string' ? options.secUid : ''
  const fullSync = options.fullSync === true
  const scope = (options.scope ?? '').trim() || DEFAULT_SCOPE

  // 只信任上次完整成功提交落盘的锚点；不拿旧库里零星已下载记录猜边界
  const stored = secUid ? readState(platform, secUid, scope) : { revision: null, anchors: [] }
  const previousAnchors = stored.anchors
  const reliableAnchors = previousAnchors.length >= MIN_BOUNDARY_MATCHES

  let pageBuffer: { id: string; pinned: boolean }[] = []
  const seenNonPinned = new Set<string>()
  /** 本次扫描遇到的最新非置顶作品（有序、去重、封顶） */
  const scannedHead: string[] = []
  let matchedIndex = -1
  let matchedCount = 0
  let boundaryReached = false
  let naturalEnd = false
  let truncated = false
  let incompleteReason: string | undefined
  let pagesEnded = 0
  let committed = false

  function flushPage(items: { id: string; pinned: boolean }[]): void {
    for (const item of items) {
      // 置顶作品每次都会出现在最前面，不能当边界依据，也不进锚点
      if (item.pinned) continue
      if (seenNonPinned.has(item.id)) continue
      seenNonPinned.add(item.id)
      if (scannedHead.length < MAX_ANCHORS) scannedHead.push(item.id)
      if (boundaryReached || !reliableAnchors) continue
      // 按锚点列表顺序向后找：容忍锚点被删、被置顶、平台顺序微调
      for (let i = matchedIndex + 1; i < previousAnchors.length; i++) {
        if (previousAnchors[i] !== item.id) continue
        matchedIndex = i
        matchedCount += 1
        if (matchedCount >= MIN_BOUNDARY_MATCHES) boundaryReached = true
        break
      }
    }
  }

  return {
    visit(id: string, pinned?: boolean): void {
      if (typeof id !== 'string' || !id) return
      pageBuffer.push({ id, pinned: pinned === true })
    },

    endPage(pageEnd: IncrementalPageEnd = {}): boolean {
      const items = pageBuffer
      pageBuffer = []
      if (pageEnd.truncated) {
        // 页中截断不能当作完整一页的判断依据
        truncated = true
      } else {
        flushPage(items)
        pagesEnded += 1
      }
      if (pageEnd.endOfList) naturalEnd = true
      return !fullSync && boundaryReached
    },

    markIncomplete(reason?: string): void {
      if (!incompleteReason) incompleteReason = reason || 'incomplete'
    },

    commit(): boolean {
      if (committed) return false
      if (truncated || incompleteReason) return false
      if (pagesEnded === 0) return false
      if (scannedHead.length === 0 && !naturalEnd) return false
      // 只有自然末尾，或增量模式下真正匹配到历史边界才允许落盘；
      // 全量途中即使匹配到旧边界、或限额停在半路，都不写
      const eligible = naturalEnd || (!fullSync && boundaryReached)
      if (!eligible) return false
      if (!secUid) return false
      const written = writeAnchors(platform, secUid, scope, [...scannedHead], stored.revision)
      if (!written) return false
      committed = true
      return true
    }
  }
}
