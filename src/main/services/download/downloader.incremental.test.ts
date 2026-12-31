import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  settings: {} as Record<string, string>,
  tasks: new Map<number, Record<string, unknown>>(),
  currentTaskId: 0,
  posts: new Map<string, Record<string, unknown>>(),
  pages: [] as unknown[],
  fetchCalls: 0,
  shareCalls: [] as { secUid: string; count: number; complete: boolean }[],
  failIds: new Set<string>(),
  backfill: false,
  abortOnPost: null as string | null,
  stopDownloadTask: null as null | ((taskId: number) => void),
  updateTask: vi.fn(),
  emitPostDownloaded: vi.fn(),
  emitSyncLog: vi.fn(),
  track: vi.fn(),
  emitPanelProgress: vi.fn(),
  downloadBilibiliCreator: vi.fn(),
  downloadKuaishouCreator: vi.fn(),
  bilibiliCookie: vi.fn(() => 'bili-cookie')
}))

let db: DatabaseSync

vi.mock('electron', () => ({ BrowserWindow: { getAllWindows: () => [] } }))
vi.mock('../../utils/ffmpeg-path', () => ({ ffmpegPath: 'ffmpeg' }))
vi.mock('../../database', () => ({
  getDatabase: () => db,
  getTaskById: (id: number) => state.tasks.get(id),
  updateTask: state.updateTask,
  getSetting: (key: string) => state.settings[key] ?? '',
  createPost: (post: Record<string, unknown>) => {
    state.posts.set(String(post.aweme_id), post)
    return { ...post, id: state.posts.size }
  },
  getPostByAwemeId: (id: string) => {
    if (state.abortOnPost === id) state.stopDownloadTask?.(state.currentTaskId)
    return state.posts.has(id) ? { aweme_id: id } : undefined
  }
}))
vi.mock('polydl', () => ({
  DouyinDownloader: class {
    async createDownloadTasks(): Promise<void> {
      return undefined
    }
  }
}))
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
vi.mock('../media', () => ({ getDownloadPath: () => '/tmp/dym-downloader-test' }))
vi.mock('../douyin/client', () => ({ diagnoseUserPost: async () => 'diag' }))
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
vi.mock('../sync-log', () => ({ emitSyncLog: state.emitSyncLog }))
vi.mock('../bilibili/client', () => ({ bilibiliCookie: state.bilibiliCookie }))
vi.mock('../bilibili/download', () => ({ downloadBilibiliCreator: state.downloadBilibiliCreator }))
vi.mock('../kuaishou/download', () => ({ downloadKuaishouCreator: state.downloadKuaishouCreator }))

import { startDownloadTask, stopDownloadTask } from './downloader'

const TABLE = 'incremental_sync_state'
const TASK_ID = 7

function page(
  ids: string[],
  options: {
    hasMore?: boolean
    statusCode?: number | null
    pinned?: boolean[]
    prohibited?: string[]
  } = {}
): {
  statusCode: number | null
  hasMore: boolean
  toAwemeDataList: () => Record<string, unknown>[]
  toRaw: () => { aweme_list: { aweme_id: string; is_top: number }[] }
} {
  const pinned = options.pinned ?? []
  const prohibited = new Set(options.prohibited ?? [])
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
        ...(prohibited.has(id) ? { isProhibited: true } : {})
      })),
    toRaw: () => ({
      aweme_list: ids.map((id, i) => ({ aweme_id: id, is_top: pinned[i] === true ? 1 : 0 }))
    })
  }
}

function makeUser(overrides: Record<string, unknown> = {}): {
  id: number
  nickname: string
  sec_uid: string
  platform: string
  aweme_count: number
  max_download_count: number
  downloaded_count: number
} {
  return {
    id: 1,
    nickname: '作者',
    sec_uid: 'sec_1',
    platform: 'douyin',
    aweme_count: 100,
    max_download_count: 0,
    downloaded_count: 0,
    ...overrides
  }
}

function seedTask(
  overrides: Record<string, unknown> = {},
  users = [makeUser()]
): {
  id: number
  name: string
  users: {
    id: number
    nickname: string
    sec_uid: string
    platform: string
    aweme_count: number
    max_download_count: number
    downloaded_count: number
  }[]
  concurrency: number
} {
  const task = { id: TASK_ID, name: '任务', users, concurrency: 1, ...overrides }
  state.tasks.set(TASK_ID, task)
  state.currentTaskId = TASK_ID
  return task
}

function seedAnchors(anchors: string[], scope: string): void {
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

function anchorsOf(scope: string): string[] | null {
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
  state.settings = {
    douyin_cookie: 'cookie',
    max_download_count: '0',
    video_download_concurrency: '1'
  }
  state.tasks = new Map()
  state.posts = new Map()
  state.pages = []
  state.fetchCalls = 0
  state.shareCalls = []
  state.failIds = new Set()
  state.backfill = false
  state.abortOnPost = null
  state.stopDownloadTask = stopDownloadTask
  vi.clearAllMocks()
  seedTask()
})

afterEach(() => {
  db.close()
})

describe('startDownloadTask 抖音增量', () => {
  it('默认增量：命中旧锚点后整页结束停止，scope=task:<id>，新作品下完才 commit，共享池不标完整', async () => {
    seedAnchors(['a', 'b', 'c'], `task:${TASK_ID}`)
    state.posts.set('a', { aweme_id: 'a' })
    state.posts.set('b', { aweme_id: 'b' })
    state.pages = [page(['n1', 'a', 'b'], { hasMore: true }), page(['n2'], { hasMore: false })]
    const result = await startDownloadTask(TASK_ID, { source: 'manual' })
    expect(result).toMatchObject({ status: 'completed', downloaded: 1 })
    expect(state.fetchCalls).toBe(1)
    expect(state.shareCalls[0]).toMatchObject({ complete: false })
    expect(state.posts.has('n1')).toBe(true)
    expect(anchorsOf(`task:${TASK_ID}`)).toEqual(['n1', 'a', 'b'])
    expect(anchorsOf('sync')).toBeNull()
  })

  it('fullSync 绕过提前停止并翻到自然末页，共享池才标完整，完整后写锚点', async () => {
    seedAnchors(['a', 'b', 'c'], `task:${TASK_ID}`)
    state.posts.set('a', { aweme_id: 'a' })
    state.posts.set('b', { aweme_id: 'b' })
    state.posts.set('c', { aweme_id: 'c' })
    state.pages = [page(['n1', 'a', 'b'], { hasMore: true }), page(['c'], { hasMore: false })]
    const result = await startDownloadTask(TASK_ID, { source: 'manual', fullSync: true })
    expect(result).toMatchObject({ status: 'completed', downloaded: 1 })
    expect(state.fetchCalls).toBe(2)
    expect(state.shareCalls[0]).toMatchObject({ complete: true })
    expect(anchorsOf(`task:${TASK_ID}`)).toEqual(['n1', 'a', 'b', 'c'])
  })

  it('限额在页中截断：不写锚点、不标共享池完整', async () => {
    seedTask({ users: [makeUser({ max_download_count: 1 })] })
    state.pages = [page(['n1', 'n2', 'n3'], { hasMore: true })]
    const result = await startDownloadTask(TASK_ID)
    expect(result).toMatchObject({ status: 'completed', downloaded: 1 })
    expect(anchorsOf(`task:${TASK_ID}`)).toBeNull()
    expect(state.shareCalls[0]).toMatchObject({ complete: false })
  })

  it('页中取消：标记截断与取消，不提交、不写共享池', async () => {
    seedAnchors(['a', 'b'], `task:${TASK_ID}`)
    state.posts.set('a', { aweme_id: 'a' })
    state.posts.set('b', { aweme_id: 'b' })
    state.abortOnPost = 'a'
    state.pages = [page(['n1', 'a', 'b'], { hasMore: false })]
    const result = await startDownloadTask(TASK_ID)
    expect(result.status).toBe('cancelled')
    expect(anchorsOf(`task:${TASK_ID}`)).toEqual(['a', 'b'])
    expect(state.shareCalls).toHaveLength(0)
  })

  it('下载失败不提交，保留旧锚点', async () => {
    seedAnchors(['a', 'b'], `task:${TASK_ID}`)
    state.posts.set('a', { aweme_id: 'a' })
    state.posts.set('b', { aweme_id: 'b' })
    state.failIds.add('n1')
    state.pages = [page(['n1', 'a', 'b'], { hasMore: true })]
    const result = await startDownloadTask(TASK_ID)
    expect(result).toMatchObject({ status: 'completed', downloaded: 0 })
    expect(anchorsOf(`task:${TASK_ID}`)).toEqual(['a', 'b'])
  })

  it('抖音 isProhibited 作品记告警跳过、不计失败，并正常推进任务锚点', async () => {
    seedAnchors(['a', 'b'], `task:${TASK_ID}`)
    state.posts.set('a', { aweme_id: 'a' })
    state.posts.set('b', { aweme_id: 'b' })
    state.pages = [page(['n1', 'bad1', 'a', 'b'], { hasMore: true, prohibited: ['bad1'] })]
    const result = await startDownloadTask(TASK_ID)
    expect(result).toMatchObject({ status: 'completed', downloaded: 1 })
    expect(state.posts.has('n1')).toBe(true)
    expect(state.posts.has('bad1')).toBe(false)
    expect(anchorsOf(`task:${TASK_ID}`)).toEqual(['n1', 'bad1', 'a', 'b'])
    expect(state.emitSyncLog).toHaveBeenCalledWith(
      expect.objectContaining({
        scope: 'task',
        level: 'warn',
        stage: 'task-user-unavailable'
      })
    )
    expect(state.emitSyncLog).toHaveBeenCalledWith(
      expect.objectContaining({
        stage: 'task-done',
        counts: expect.objectContaining({ success: 1, failed: 0 })
      })
    )
  })
})

describe('startDownloadTask 平台任务透传 fullSync/scope', () => {
  it('bilibili 永久失效稿件不计入任务失败数并记录告警', async () => {
    state.tasks.set(9, {
      id: 9,
      name: 'B站任务',
      concurrency: 1,
      users: [makeUser({ id: 2, platform: 'bilibili', sec_uid: 'bili_1', nickname: 'UP主' })]
    })
    state.downloadBilibiliCreator.mockImplementation(async (_user, hooks) => {
      hooks.onProgress?.({
        current: 2,
        total: 2,
        downloaded: 1,
        skipped: 0,
        message: '已完成 2/2'
      })
      return {
        downloaded: 1,
        skipped: 0,
        locked: 0,
        aborted: false,
        unavailable: 1,
        unavailableItems: [{ id: 'BV1gone', reason: 'B站接口业务码 -404：啥都木有' }]
      }
    })
    const result = await startDownloadTask(9, { source: 'manual' })
    expect(result).toMatchObject({ status: 'completed', downloaded: 1 })
    expect(state.emitSyncLog).toHaveBeenCalledWith(
      expect.objectContaining({
        scope: 'task',
        level: 'warn',
        stage: 'task-user-unavailable'
      })
    )
    expect(state.emitSyncLog).toHaveBeenCalledWith(
      expect.objectContaining({
        stage: 'task-user-done',
        level: 'warn',
        counts: { success: 1, failed: 0, skipped: 0 }
      })
    )
    expect(state.emitSyncLog).toHaveBeenCalledWith(
      expect.objectContaining({
        stage: 'task-done',
        level: 'success',
        counts: { success: 1, failed: 0, skipped: 0 }
      })
    )
  })
  it('bilibili/kuaishou 任务用户均透传 fullSync 与 scope=task:<id>', async () => {
    state.tasks.set(8, {
      id: 8,
      name: '平台任务',
      concurrency: 2,
      users: [
        makeUser({ id: 2, platform: 'bilibili', sec_uid: 'bili_1', nickname: 'B' }),
        makeUser({ id: 3, platform: 'kuaishou', sec_uid: 'ks_1', nickname: 'K' })
      ]
    })
    state.downloadBilibiliCreator.mockResolvedValue({
      downloaded: 0,
      skipped: 0,
      locked: 0,
      aborted: false
    })
    state.downloadKuaishouCreator.mockResolvedValue({ downloaded: 0, skipped: 0, aborted: false })
    const manual = await startDownloadTask(8, { source: 'manual', fullSync: true })
    expect(manual.status).toBe('completed')
    expect(state.downloadBilibiliCreator).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: 2 }),
      expect.objectContaining({ fullSync: true, scope: 'task:8', source: 'task' })
    )
    expect(state.downloadKuaishouCreator).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: 3 }),
      expect.objectContaining({ fullSync: true, scope: 'task:8', source: 'task' })
    )
    await startDownloadTask(8, { source: 'schedule' })
    expect(state.downloadBilibiliCreator).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: 2 }),
      expect.objectContaining({ fullSync: false, scope: 'task:8', source: 'task' })
    )
    expect(state.downloadKuaishouCreator).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: 3 }),
      expect.objectContaining({ fullSync: false, scope: 'task:8', source: 'task' })
    )
  })
})
