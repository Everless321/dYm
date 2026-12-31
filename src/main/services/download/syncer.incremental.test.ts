import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  user: null as null | Record<string, unknown>,
  settings: {} as Record<string, string>,
  posts: new Map<string, Record<string, unknown>>(),
  pages: [] as unknown[],
  fetchCalls: 0,
  shareCalls: [] as { secUid: string; count: number; complete: boolean }[],
  failIds: new Set<string>(),
  backfill: false,
  abortOnPost: null as string | null,
  stopUserSync: null as null | ((userId: number) => void),
  updateUserSyncStatus: vi.fn(),
  emitPostDownloaded: vi.fn(),
  emitSyncLog: vi.fn(),
  track: vi.fn(),
  recordDouyinRisk: vi.fn(),
  emitPanelProgress: vi.fn(),
  downloadBilibiliCreator: vi.fn(),
  downloadKuaishouCreator: vi.fn(),
  readBilibiliConcurrency: vi.fn(() => 1),
  readKuaishouConcurrency: vi.fn(() => 1),
  lockedNote: vi.fn(() => '')
}))

let db: DatabaseSync

vi.mock('electron', () => ({ BrowserWindow: { getAllWindows: () => [] } }))
vi.mock('../../database', () => ({
  getDatabase: () => db,
  getUserById: (id: number) => (state.user && state.user.id === id ? state.user : undefined),
  getSetting: (key: string) => state.settings[key] ?? '',
  createPost: (post: Record<string, unknown>) => {
    state.posts.set(String(post.aweme_id), post)
    return { ...post, id: state.posts.size }
  },
  getPostByAwemeId: (id: string) => {
    if (state.abortOnPost === id) state.stopUserSync?.(Number(state.user?.id))
    return state.posts.has(id) ? { aweme_id: id } : undefined
  },
  updateUserSyncStatus: state.updateUserSyncStatus
}))
vi.mock('polydl', () => ({
  DouyinDownloader: class {
    async createDownloadTasks(): Promise<void> {
      return undefined
    }
  }
}))
vi.mock('./downloader', () => ({ convertFolderImagesToJpg: async () => {} }))
vi.mock('./validator', () => ({
  validateDownloadFolder: (folder: string) => {
    const id = String(folder).split(/[\\/]/).pop() ?? ''
    return !state.failIds.has(id)
  },
  cleanupFailedDownload: vi.fn(),
  expectsMusic: () => false
}))
vi.mock('../scripts/emit', () => ({ emitPostDownloaded: state.emitPostDownloaded }))
vi.mock('../telemetry', () => ({ track: state.track }))
vi.mock('../media', () => ({ getDownloadPath: () => '/tmp/dym-syncer-test' }))
vi.mock('../douyin/client', () => ({ diagnoseUserPost: async () => 'diag' }))
vi.mock('../douyin/risk-alert', () => ({ recordDouyinRisk: state.recordDouyinRisk }))
vi.mock('../douyin/jingxuan', () => ({ withOriginalVideo: async (data: unknown) => data }))
vi.mock('../douyin/user-post', () => ({
  fetchUserPostPages: async function* () {
    for (const page of state.pages) {
      state.fetchCalls += 1
      yield page
    }
  }
}))
vi.mock('../pool/share', () => ({
  lookupPool: async () => new Set<string>(),
  downloadFromPool: async () => false,
  sharePostList: (secUid: string, listed: unknown[], complete: boolean) => {
    state.shareCalls.push({ secUid, count: listed.length, complete })
  }
}))
vi.mock('../panel/progress', () => ({ emitPanelProgress: state.emitPanelProgress }))
vi.mock('./limit-mode', () => ({ isBackfillLimitMode: () => state.backfill }))
vi.mock('../bilibili/download', () => ({
  downloadBilibiliCreator: state.downloadBilibiliCreator,
  lockedNote: state.lockedNote,
  readBilibiliConcurrency: state.readBilibiliConcurrency
}))
vi.mock('../kuaishou/download', () => ({
  downloadKuaishouCreator: state.downloadKuaishouCreator,
  readKuaishouConcurrency: state.readKuaishouConcurrency
}))
vi.mock('../sync-log', () => ({ emitSyncLog: state.emitSyncLog }))

import { startUserSync, stopUserSync } from './syncer'

const TABLE = 'incremental_sync_state'

function page(
  ids: string[],
  options: {
    hasMore?: boolean
    statusCode?: number | null
    pinned?: boolean[]
    flags?: Record<string, { isProhibited?: boolean | number; privateStatus?: number }>
  } = {}
) {
  const pinned = options.pinned ?? []
  return {
    statusCode: options.statusCode === undefined ? 0 : options.statusCode,
    hasMore: options.hasMore === true,
    toAwemeDataList: () =>
      ids.map((id) => ({
        awemeId: id,
        awemeType: 0,
        nickname: '作者',
        caption: '',
        desc: '',
        descRaw: '',
        createTime: '2026-01-01',
        ...options.flags?.[id]
      })),
    toRaw: () => ({
      aweme_list: ids.map((id, i) => ({ aweme_id: id, is_top: pinned[i] === true ? 1 : 0 }))
    })
  }
}

function seedAnchors(anchors: string[], scope = 'sync'): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ${TABLE} (
      platform TEXT NOT NULL, sec_uid TEXT NOT NULL, scope TEXT NOT NULL,
      anchors TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL,
      PRIMARY KEY (platform, sec_uid, scope)
    )
  `)
  db.prepare(
    `INSERT INTO ${TABLE} (platform, sec_uid, scope, anchors, revision, updated_at)
     VALUES (?, ?, ?, ?, 1, ?)
     ON CONFLICT(platform, sec_uid, scope) DO UPDATE SET
       anchors = excluded.anchors, revision = excluded.revision`
  ).run('douyin', 'sec_1', scope, JSON.stringify(anchors), 1)
}

function anchorsOf(scope = 'sync'): string[] | null {
  const hasTable = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(TABLE)
  if (!hasTable) return null
  const row = db
    .prepare(
      `SELECT anchors FROM ${TABLE} WHERE platform = 'douyin' AND sec_uid = 'sec_1' AND scope = ?`
    )
    .get(scope) as { anchors?: string } | undefined
  return row?.anchors ? (JSON.parse(row.anchors) as string[]) : null
}

beforeEach(() => {
  db = new DatabaseSync(':memory:')
  state.user = {
    id: 1,
    nickname: '作者',
    sec_uid: 'sec_1',
    platform: 'douyin',
    aweme_count: 100,
    max_download_count: 0
  }
  state.settings = {
    douyin_cookie: 'cookie',
    max_download_count: '0',
    video_download_concurrency: '1'
  }
  state.posts = new Map()
  state.pages = []
  state.fetchCalls = 0
  state.shareCalls = []
  state.failIds = new Set()
  state.backfill = false
  state.abortOnPost = null
  state.stopUserSync = stopUserSync
  vi.clearAllMocks()
})

afterEach(() => {
  db.close()
})

describe('startUserSync 抖音增量', () => {
  it('置顶不参与边界：跨页命中 ≥2 个旧锚点才整页结束停止，新作品下完才 commit，共享池不标完整', async () => {
    seedAnchors(['a', 'b', 'c'])
    state.posts.set('a', { aweme_id: 'a' })
    state.posts.set('b', { aweme_id: 'b' })
    state.pages = [
      page(['a', 'b'], { hasMore: true, pinned: [true, true] }),
      page(['n1', 'a', 'b'], { hasMore: true }),
      page(['n2'], { hasMore: false })
    ]
    const result = await startUserSync(1, { source: 'manual' })
    expect(result).toMatchObject({ status: 'completed', downloaded: 1, skipped: 2 })
    expect(state.fetchCalls).toBe(2)
    expect(state.shareCalls[0]).toMatchObject({ complete: false })
    expect(state.posts.has('n1')).toBe(true)
    expect(anchorsOf('sync')).toEqual(['n1', 'a', 'b'])
  })

  it('fullSync 绕过提前结束并翻到平台自然末页，只有真实末页才允许共享池标完整', async () => {
    seedAnchors(['a', 'b', 'c'])
    state.posts.set('a', { aweme_id: 'a' })
    state.posts.set('b', { aweme_id: 'b' })
    state.posts.set('c', { aweme_id: 'c' })
    state.pages = [page(['n1', 'a', 'b'], { hasMore: true }), page(['c'], { hasMore: false })]
    const result = await startUserSync(1, { source: 'manual', fullSync: true })
    expect(result).toMatchObject({ status: 'completed', downloaded: 1, skipped: 3 })
    expect(state.fetchCalls).toBe(2)
    expect(state.shareCalls[0]).toMatchObject({ complete: true })
    expect(anchorsOf('sync')).toEqual(['n1', 'a', 'b', 'c'])
  })

  it('下载失败不提交、保留旧锚点，下一轮仍可重试', async () => {
    seedAnchors(['a', 'b'])
    state.posts.set('a', { aweme_id: 'a' })
    state.posts.set('b', { aweme_id: 'b' })
    state.failIds.add('n1')
    state.pages = [page(['n1', 'a', 'b'], { hasMore: true })]
    const result = await startUserSync(1)
    expect(result).toMatchObject({ status: 'failed', downloaded: 0 })
    expect(anchorsOf('sync')).toEqual(['a', 'b'])
    expect(state.shareCalls[0]).toMatchObject({ complete: false })
  })

  it('永久失效作品记警告和可查失败，不阻断其它作品与锚点推进', async () => {
    seedAnchors(['a', 'b'])
    state.posts.set('a', { aweme_id: 'a' })
    state.posts.set('b', { aweme_id: 'b' })
    state.pages = [
      page(['bad', 'bad2', 'good', 'a', 'b'], {
        hasMore: true,
        flags: {
          bad: { isProhibited: true },
          bad2: { isProhibited: true }
        }
      })
    ]
    const result = await startUserSync(1)
    expect(result).toMatchObject({
      status: 'completed',
      downloaded: 1,
      skipped: 2,
      unavailable: 2,
      unavailableItems: [
        { id: 'bad', reason: expect.stringContaining('isProhibited') },
        { id: 'bad2', reason: expect.stringContaining('isProhibited') }
      ]
    })
    expect(state.posts.has('good')).toBe(true)
    expect(state.posts.has('bad')).toBe(false)
    expect(state.posts.has('bad2')).toBe(false)
    expect(anchorsOf('sync')).toEqual(['bad', 'bad2', 'good', 'a', 'b'])
    const warn = state.emitSyncLog.mock.calls
      .map((call) => call[0] as { stage?: string; level?: string; message?: string; counts?: { failed?: number } })
      .find((entry) => entry.stage === 'sync-unavailable')
    expect(warn).toMatchObject({ level: 'warn', counts: { failed: 2 } })
    expect(warn?.message).toContain('bad')
  })

  it('同时存在临时下载失败时仍失败且不提交锚点', async () => {
    seedAnchors(['a', 'b'])
    state.posts.set('a', { aweme_id: 'a' })
    state.posts.set('b', { aweme_id: 'b' })
    state.failIds.add('good')
    state.pages = [
      page(['bad', 'good', 'a', 'b'], {
        hasMore: true,
        flags: { bad: { isProhibited: true } }
      })
    ]
    const result = await startUserSync(1)
    expect(result).toMatchObject({ status: 'failed', downloaded: 0, unavailable: 1 })
    expect(anchorsOf('sync')).toEqual(['a', 'b'])
    expect(state.shareCalls[0]).toMatchObject({ complete: false })
  })

  it('页中取消：标记截断与取消，不提交、不标记共享池完整', async () => {
    seedAnchors(['a', 'b'])
    state.posts.set('a', { aweme_id: 'a' })
    state.posts.set('b', { aweme_id: 'b' })
    state.abortOnPost = 'b'
    state.pages = [page(['n1', 'a', 'b'], { hasMore: false })]
    const result = await startUserSync(1)
    expect(result.status).toBe('cancelled')
    expect(anchorsOf('sync')).toEqual(['a', 'b'])
    expect(state.shareCalls).toHaveLength(0)
  })

  it('限额在页中截断：不写锚点，共享池不算完整', async () => {
    state.user = { ...state.user, max_download_count: 1 }
    state.pages = [page(['n1', 'n2', 'n3'], { hasMore: true })]
    const result = await startUserSync(1)
    expect(result).toMatchObject({ status: 'completed', downloaded: 1 })
    expect(anchorsOf('sync')).toBeNull()
    expect(state.shareCalls[0]).toMatchObject({ complete: false })
  })

  it('限额恰好停在整页末尾但未到自然末尾：首次无锚点也不建立基线', async () => {
    state.user = { ...state.user, max_download_count: 2 }
    state.settings.video_download_concurrency = '2'
    state.pages = [page(['n1', 'n2'], { hasMore: true }), page(['n3'], { hasMore: false })]
    const result = await startUserSync(1)
    expect(result).toMatchObject({ status: 'completed', downloaded: 2 })
    expect(state.fetchCalls).toBe(1)
    expect(anchorsOf('sync')).toBeNull()
    expect(state.shareCalls[0]).toMatchObject({ complete: false })
  })

  it('只有单个旧锚点不会提前停止：继续翻到平台末页后提交基线', async () => {
    state.settings.video_download_concurrency = '2'
    seedAnchors(['a'])
    state.posts.set('a', { aweme_id: 'a' })
    state.pages = [page(['n1', 'a'], { hasMore: true }), page(['n2'], { hasMore: false })]
    const result = await startUserSync(1)
    expect(result).toMatchObject({ status: 'completed', downloaded: 2, skipped: 1 })
    expect(state.fetchCalls).toBe(2)
    expect(state.shareCalls[0]).toMatchObject({ complete: true })
    expect(anchorsOf('sync')).toEqual(['n1', 'a', 'n2'])
  })

  it('风控（status_code 非 0 或 null）失败且不提交、不写共享池', async () => {
    seedAnchors(['a', 'b'])
    state.pages = [page([], { statusCode: -1, hasMore: true })]
    const result = await startUserSync(1)
    expect(result.status).toBe('failed')
    expect(anchorsOf('sync')).toEqual(['a', 'b'])
    expect(state.shareCalls).toHaveLength(0)
    expect(state.recordDouyinRisk).toHaveBeenCalled()

    state.pages = [page([], { statusCode: null, hasMore: true })]
    const second = await startUserSync(1)
    expect(second.status).toBe('failed')
    expect(anchorsOf('sync')).toEqual(['a', 'b'])
    expect(state.shareCalls).toHaveLength(0)
  })
})

describe('startUserSync 平台分支透传 fullSync/scope', () => {
  it.each(['bilibili', 'kuaishou'] as const)(
    '%s 单人同步透传 fullSync 与 scope=sync',
    async (platform) => {
      state.user = { ...state.user, platform }
      state.downloadBilibiliCreator.mockResolvedValue({
        downloaded: 1,
        skipped: 0,
        locked: 0,
        aborted: false
      })
      state.downloadKuaishouCreator.mockResolvedValue({ downloaded: 1, skipped: 0, aborted: false })
      const manual = await startUserSync(1, { source: 'manual', fullSync: true })
      expect(manual.status).toBe('completed')
      const creator =
        platform === 'bilibili' ? state.downloadBilibiliCreator : state.downloadKuaishouCreator
      expect(creator).toHaveBeenLastCalledWith(
        expect.objectContaining({ id: 1 }),
        expect.objectContaining({ fullSync: true, scope: 'sync', source: 'sync' })
      )
      await startUserSync(1, { source: 'schedule' })
      expect(creator).toHaveBeenLastCalledWith(
        expect.objectContaining({ id: 1 }),
        expect.objectContaining({ fullSync: false, scope: 'sync', source: 'sync' })
      )
    }
  )
})
