import { BilibiliApiError } from './client'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const settings: Record<string, string> = {}
const existing = new Set<string>()

vi.mock('electron', () => ({ net: { fetch: vi.fn() } }))
const createPost = vi.fn()
vi.mock('../../database', async () => {
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(':memory:')
  return {
    getSetting: (key: string) => settings[key] ?? '',
    getPostByAwemeId: (id: string) => (existing.has(id) ? { aweme_id: id } : undefined),
    createPost: (...args: unknown[]) => createPost(...args),
    getDatabase: () => db
  }
})
vi.mock('../media', async () => {
  const { tmpdir } = await import('os')
  return { getDownloadPath: () => `${tmpdir()}/dym-bilibili-download-test` }
})
vi.mock('../scripts/emit', () => ({ emitPostDownloaded: vi.fn() }))
vi.mock('../../utils/ffmpeg-path', () => ({ ffmpegPath: 'ffmpeg' }))

// 投稿列表按 30 个一页，从新到旧编号 BV0000000000 起
const TOTAL = 75
const bvid = (index: number): string => `BV${String(index).padStart(10, '0')}`
const defaultPublication = async (_mid: number, page: number): Promise<{
  videos: { bvid: string; title: string; description: string; pic: string; created: number }[]
  total: number
  pageSize: number
}> => ({
  videos: Array.from({ length: 30 }, (_, i) => (page - 1) * 30 + i)
    .filter((index) => index < TOTAL)
    .map((index) => ({ bvid: bvid(index), title: '', description: '', pic: '', created: 0 })),
  total: TOTAL,
  pageSize: 30
})
const fetchPublicationPage = vi.fn(defaultPublication)

// 默认详情一律失败，作品不会真正下载，只测挑选逻辑
const fetchVideoDetail = vi.fn()
const fetchPlayUrl = vi.fn()
vi.mock('./client', async () => ({
  BilibiliApiError: (await vi.importActual<typeof import('./client')>('./client')).BilibiliApiError,
  BilibiliRiskControlError: class extends Error {},
  bilibiliCookie: () => 'SESSDATA=x',
  bilibiliHeaders: () => ({}),
  fetchPlayUrl: (...args: unknown[]) => fetchPlayUrl(...args),
  fetchPublicationPage: (mid: number, page: number) => fetchPublicationPage(mid, page),
  fetchSubtitleTracks: vi.fn(),
  fetchVideoDetail: (...args: unknown[]) => fetchVideoDetail(...args),
  normalizeAssetUrl: (url: string) => url,
  withApiThrottle: <T>(task: () => Promise<T>) => task()
}))

const { net } = await import('electron')
const testDb = (await import('../../database')).getDatabase()
const { downloadBilibiliCreator } = await import('./download')

const creator = { uid: '1', nickname: 'up', sec_uid: 'bili_1', platform_settings: '{}' } as never
const detail = (overrides: object = {}): object => ({
  bvid: bvid(0),
  title: '',
  desc: '',
  pic: '',
  pubdate: 0,
  pages: [{ cid: 1, page: 1, part: '' }],
  chargeLocked: false,
  ...overrides
})
const downloadOne = (): ReturnType<typeof downloadBilibiliCreator> =>
  downloadBilibiliCreator(creator, {
    limit: 1,
    concurrency: 1,
    isAborted: () => false,
    onlyBvids: [bvid(0)]
  })

/** 跑一次同步，返回准备下载的数量和翻了几页 */
async function plan(limit: number): Promise<{ pending: number; pages: number }> {
  let pending = -1
  await downloadBilibiliCreator(creator, {
    limit,
    concurrency: 1,
    isAborted: () => false,
    onProgress: (event) => {
      if (event.message.startsWith('准备下载') || event.message.includes('没有新的投稿')) {
        pending = event.total
      }
    }
  })
  return { pending, pages: fetchPublicationPage.mock.calls.length }
}

describe('downloadBilibiliCreator 下载数量限制', () => {
  beforeEach(() => {
    for (const key of Object.keys(settings)) delete settings[key]
    existing.clear()
    fetchPublicationPage.mockClear()
    fetchVideoDetail.mockReset().mockRejectedValue(new Error('skip'))
    // 作品详情被故意设成失败，下载失败日志是预期内的
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  it('默认只看最新 N 个：最新 5 个都已下载时不再往旧的翻', async () => {
    for (let i = 0; i < 5; i++) existing.add(bvid(i))
    expect(await plan(5)).toEqual({ pending: 0, pages: 1 })
  })

  it('默认只看最新 N 个：只补最新 N 个里缺的', async () => {
    existing.add(bvid(0))
    existing.add(bvid(2))
    expect(await plan(5)).toEqual({ pending: 3, pages: 1 })
  })

  it('补齐模式：跳过已下载的，凑够 N 个未下载的', async () => {
    settings.download_limit_mode = 'backfill'
    for (let i = 0; i < 32; i++) existing.add(bvid(i))
    // 前 32 个都下过，要翻到第 2 页才能凑够 5 个
    expect(await plan(5)).toEqual({ pending: 5, pages: 2 })
  })

  it('不限数量时两种方式都翻完全部', async () => {
    expect(await plan(0)).toEqual({ pending: TOTAL, pages: 3 })
  })
})

describe('downloadBilibiliCreator 只能试看的作品', () => {
  beforeEach(() => {
    existing.clear()
    createPost.mockClear()
    fetchPlayUrl.mockReset()
    vi.mocked(net.fetch).mockClear()
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  it('充电专属且没充电：跳过，不请求播放地址，不算下载失败', async () => {
    fetchVideoDetail.mockReset().mockResolvedValue(detail({ chargeLocked: true }))
    const result = await downloadOne()
    expect(result).toMatchObject({ downloaded: 0, locked: 1 })
    expect(fetchPlayUrl).not.toHaveBeenCalled()
    expect(createPost).not.toHaveBeenCalled()
  })

  it('播放地址只有一段明显短于完整时长的 durl：按试看跳过，不下载也不入库', async () => {
    fetchVideoDetail.mockReset().mockResolvedValue(detail())
    // 实测充电专属：5 分钟的视频只给 25 秒 durl
    fetchPlayUrl.mockResolvedValue({
      timelength: 305_299,
      durl: [{ url: 'https://cdn.example/preview.mp4', length: 24_985 }]
    })
    const result = await downloadOne()
    expect(result).toMatchObject({ downloaded: 0, locked: 1 })
    expect(net.fetch).not.toHaveBeenCalled()
    expect(createPost).not.toHaveBeenCalled()
  })
})

/** 只开封面下载：详情里 pic 为空时不下任何文件，但会正常入库并算下载成功 */
const incrementalCreator = {
  uid: '1',
  nickname: 'up',
  sec_uid: 'bili_1',
  platform_settings: JSON.stringify({
    downloadVideo: false,
    downloadAudio: false,
    downloadDanmaku: false,
    downloadSubtitle: false,
    downloadCover: true
  })
} as never

const ANCHOR_TABLE = 'incremental_sync_state'

function resetIncrementalTable(): void {
  testDb.exec(`DROP TABLE IF EXISTS ${ANCHOR_TABLE}`)
}

function anchorsOf(scope = 'sync'): string[] | null {
  const hasTable = testDb
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(ANCHOR_TABLE)
  if (!hasTable) return null
  const row = testDb
    .prepare(`SELECT anchors FROM ${ANCHOR_TABLE} WHERE platform = ? AND sec_uid = ? AND scope = ?`)
    .get('bilibili', 'bili_1', scope) as { anchors?: string } | undefined
  return row?.anchors ? (JSON.parse(row.anchors) as string[]) : null
}

function seedAnchors(ids: string[], scope = 'sync'): void {
  testDb.exec(`
    CREATE TABLE IF NOT EXISTS ${ANCHOR_TABLE} (
      platform TEXT NOT NULL, sec_uid TEXT NOT NULL, scope TEXT NOT NULL,
      anchors TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL,
      PRIMARY KEY (platform, sec_uid, scope)
    )
  `)
  testDb
    .prepare(
      `INSERT INTO ${ANCHOR_TABLE} (platform, sec_uid, scope, anchors, revision, updated_at)
       VALUES (?, ?, ?, ?, 0, 1)`
    )
    .run('bilibili', 'bili_1', scope, JSON.stringify(ids))
}

function setPublicationList(ids: string[], pageSize: number): void {
  const total = ids.length
  fetchPublicationPage.mockImplementation(async (_mid: number, page: number) => ({
    videos: ids
      .slice((page - 1) * pageSize, page * pageSize)
      .map((id) => ({ bvid: id, title: '', description: '', pic: '', created: 0 })),
    total,
    pageSize
  }))
}

function runIncremental(
  options: { limit?: number; fullSync?: boolean; scope?: string } = {}
): ReturnType<typeof downloadBilibiliCreator> {
  return downloadBilibiliCreator(incrementalCreator, {
    limit: options.limit ?? 0,
    concurrency: 1,
    isAborted: () => false,
    fullSync: options.fullSync,
    scope: options.scope
  })
}

describe('downloadBilibiliCreator 增量同步', () => {
  beforeEach(() => {
    for (const key of Object.keys(settings)) delete settings[key]
    existing.clear()
    createPost.mockReset().mockImplementation((post: { aweme_id?: string }) => {
      if (post?.aweme_id) existing.add(post.aweme_id)
    })
    fetchPublicationPage.mockReset().mockImplementation(defaultPublication)
    fetchVideoDetail.mockReset().mockImplementation(async (input: { bvid: string }) =>
      detail({ bvid: input.bvid })
    )
    resetIncrementalTable()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  it('首次无锚点：完整翻到自然末尾且下载成功后才提交基线', async () => {
    const ids = [bvid(0), bvid(1), bvid(2)]
    setPublicationList(ids, 3)
    const result = await runIncremental({ scope: 'sync' })
    expect(result).toMatchObject({ downloaded: 3, aborted: false })
    expect(fetchPublicationPage).toHaveBeenCalledTimes(1)
    expect(anchorsOf('sync')).toEqual(ids)
  })

  it('跨重启命中两个旧锚点后不再请求下一页，成功后更新锚点', async () => {
    const anchors = [bvid(2), bvid(3)]
    seedAnchors(anchors, 'sync')
    for (const id of anchors) existing.add(id)
    const ids = [bvid(0), bvid(1), anchors[0], anchors[1], bvid(4), bvid(5), bvid(6)]
    setPublicationList(ids, 3)
    const result = await runIncremental({ scope: 'sync' })
    // 边界页仍要整页消费完：第 2 页里锚点之后的新作品也要下载
    expect(result).toMatchObject({ downloaded: 4, skipped: 2, aborted: false })
    // 第 1 页只命中 1 个旧锚点，继续；第 2 页命中第 2 个旧锚点即停，不请求第 3 页
    expect(fetchPublicationPage).toHaveBeenCalledTimes(2)
    expect(anchorsOf('sync')?.slice(0, 4)).toEqual([bvid(0), bvid(1), anchors[0], anchors[1]])
  })

  it('fullSync 绕过提前结束，翻到自然末尾才提交', async () => {
    const anchors = [bvid(2), bvid(3)]
    seedAnchors(anchors, 'sync')
    for (const id of anchors) existing.add(id)
    const ids = [bvid(0), bvid(1), anchors[0], anchors[1], bvid(4), bvid(5), bvid(6), bvid(7)]
    setPublicationList(ids, 3)
    const result = await runIncremental({ scope: 'sync', fullSync: true })
    expect(result).toMatchObject({ downloaded: 6, skipped: 2, aborted: false })
    expect(fetchPublicationPage).toHaveBeenCalledTimes(3)
    expect(anchorsOf('sync')).toEqual(ids)
  })

  it('限额截断（页中或页尾未到边界）不提交', async () => {
    setPublicationList(
      [bvid(0), bvid(1), bvid(2), bvid(3), bvid(4), bvid(5), bvid(6)],
      3
    )
    await runIncremental({ limit: 2, scope: 'sync' })
    expect(anchorsOf('sync')).toBeNull()
    await runIncremental({ limit: 3, scope: 'sync' })
    expect(anchorsOf('sync')).toBeNull()
  })

  it('下载失败不提交，下次重试成功才提交', async () => {
    const ids = [bvid(0), bvid(1)]
    setPublicationList(ids, 2)
    fetchVideoDetail.mockImplementation(async (input: { bvid: string }) => {
      if (input.bvid === ids[0]) throw new Error('network down')
      return detail({ bvid: input.bvid })
    })
    const first = await runIncremental({ scope: 'sync' })
    expect(first).toMatchObject({ downloaded: 1 })
    expect(anchorsOf('sync')).toBeNull()
    fetchVideoDetail.mockImplementation(async (input: { bvid: string }) =>
      detail({ bvid: input.bvid })
    )
    const second = await runIncremental({ scope: 'sync' })
    expect(second).toMatchObject({ downloaded: 1, aborted: false })
    expect(anchorsOf('sync')).toEqual(ids)
  })

  it('单作品永久失效（62002）：记警告、不计成功，仍可提交锚点', async () => {
    const ids = [bvid(0)]
    setPublicationList(ids, 1)
    fetchVideoDetail.mockImplementation(async () => {
      throw new BilibiliApiError(62002, '稿件不可见')
    })
    const result = await runIncremental({ scope: 'sync' })
    expect(result).toMatchObject({
      downloaded: 0,
      locked: 0,
      aborted: false,
      unavailable: 1,
      unavailableItems: [{ id: bvid(0) }]
    })
    expect(createPost).not.toHaveBeenCalled()
    expect(anchorsOf('sync')).toEqual(ids)
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('永久不可用'))
  })

  it('永久失效不阻断其它作品：其它作品照常下载且锚点推进', async () => {
    const ids = [bvid(0), bvid(1)]
    setPublicationList(ids, 2)
    fetchVideoDetail.mockImplementation(async (input: { bvid: string }) => {
      if (input.bvid === ids[0]) throw new BilibiliApiError(-404, '啥都木有')
      return detail({ bvid: input.bvid })
    })
    const result = await runIncremental({ scope: 'sync' })
    expect(result).toMatchObject({
      downloaded: 1,
      skipped: 0,
      unavailable: 1,
      unavailableItems: [{ id: ids[0] }]
    })
    expect(createPost).toHaveBeenCalledTimes(1)
    expect(createPost.mock.calls[0][0]).toMatchObject({ aweme_id: ids[1] })
    expect(anchorsOf('sync')).toEqual(ids)
  })

  it('审核中（62004）等临时业务码不判永久失效，仍不提交锚点', async () => {
    const ids = [bvid(0)]
    setPublicationList(ids, 1)
    fetchVideoDetail.mockImplementation(async () => {
      throw new BilibiliApiError(62004, '稿件审核中')
    })
    const result = await runIncremental({ scope: 'sync' })
    expect(result).toMatchObject({ downloaded: 0, unavailable: 0, unavailableItems: [] })
    expect(anchorsOf('sync')).toBeNull()
    expect(console.error).toHaveBeenCalled()
  })

  it('翻页中途取消不提交', async () => {
    setPublicationList([bvid(0), bvid(1), bvid(2), bvid(3), bvid(4), bvid(5)], 3)
    let aborted = false
    const result = await downloadBilibiliCreator(incrementalCreator, {
      limit: 0,
      concurrency: 1,
      isAborted: () => aborted,
      scope: 'sync',
      onProgress: (event) => {
        if (event.phase === 'fetch' && event.message.startsWith('已获取')) aborted = true
      }
    })
    expect(result.aborted).toBe(true)
    expect(anchorsOf('sync')).toBeNull()
  })

  it('下载阶段中断不提交', async () => {
    const ids = [bvid(0), bvid(1)]
    setPublicationList(ids, 2)
    let aborted = false
    fetchVideoDetail.mockImplementation(async (input: { bvid: string }) => {
      aborted = true
      return detail({ bvid: input.bvid })
    })
    const result = await downloadBilibiliCreator(incrementalCreator, {
      limit: 0,
      concurrency: 1,
      isAborted: () => aborted,
      scope: 'sync'
    })
    expect(result).toMatchObject({ downloaded: 1, aborted: true })
    expect(anchorsOf('sync')).toBeNull()
  })

  it('充电专属试看（locked）不算失败，不阻止自然末尾提交', async () => {
    const ids = [bvid(0), bvid(1)]
    setPublicationList(ids, 2)
    fetchVideoDetail.mockImplementation(async (input: { bvid: string }) =>
      detail({ bvid: input.bvid, chargeLocked: input.bvid === ids[0] })
    )
    const result = await runIncremental({ scope: 'sync' })
    expect(result).toMatchObject({ downloaded: 1, locked: 1, aborted: false })
    expect(anchorsOf('sync')).toEqual(ids)
  })

  it('不同 scope 的锚点互不覆盖：sync 的锚点不会让 task:1 提前停止', async () => {
    const anchors = [bvid(2), bvid(3)]
    seedAnchors(anchors, 'sync')
    for (const id of anchors) existing.add(id)
    const ids = [bvid(0), bvid(1), anchors[0], anchors[1], bvid(4), bvid(5), bvid(6)]
    setPublicationList(ids, 3)
    const result = await runIncremental({ scope: 'task:1' })
    expect(result).toMatchObject({ downloaded: 5, skipped: 2, aborted: false })
    expect(fetchPublicationPage).toHaveBeenCalledTimes(3)
    expect(anchorsOf('sync')).toEqual(anchors)
    expect(anchorsOf('task:1')).toEqual(ids)
  })
})
