import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createIncrementalScan } from './incremental'

let db: DatabaseSync
vi.mock('../../database', () => ({ getDatabase: () => db }))

const TABLE = 'incremental_sync_state'

interface ScanOptions {
  platform?: 'douyin' | 'bilibili' | 'kuaishou'
  secUid?: string
  fullSync?: boolean
  scope?: string
}

function scanOf(options: ScanOptions = {}): ReturnType<typeof createIncrementalScan> {
  return createIncrementalScan({
    platform: options.platform ?? 'douyin',
    secUid: options.secUid ?? 'sec_1',
    fullSync: options.fullSync,
    scope: options.scope
  })
}

function seedAnchors(anchors: string[], scope = 'default'): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ${TABLE} (
      platform TEXT NOT NULL, sec_uid TEXT NOT NULL, scope TEXT NOT NULL,
      anchors TEXT NOT NULL, updated_at INTEGER NOT NULL,
      PRIMARY KEY (platform, sec_uid, scope)
    )
  `)
  db.prepare(
    `INSERT INTO ${TABLE} (platform, sec_uid, scope, anchors, updated_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(platform, sec_uid, scope) DO UPDATE SET anchors = excluded.anchors`
  ).run('douyin', 'sec_1', scope, JSON.stringify(anchors), 1)
}

function anchorsOf(scope = 'default', platform = 'douyin', secUid = 'sec_1'): string[] | null {
  const hasTable = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(TABLE)
  if (!hasTable) return null
  const row = db
    .prepare(`SELECT anchors FROM ${TABLE} WHERE platform = ? AND sec_uid = ? AND scope = ?`)
    .get(platform, secUid, scope) as { anchors: string } | undefined
  return row ? (JSON.parse(row.anchors) as string[]) : null
}

function runPage(scan: ReturnType<typeof createIncrementalScan>, ids: (string | [string, boolean])[]): boolean {
  for (const id of ids) {
    if (Array.isArray(id)) scan.visit(id[0], id[1])
    else scan.visit(id)
  }
  return scan.endPage()
}

beforeEach(() => {
  db = new DatabaseSync(':memory:')
})

afterEach(() => {
  vi.restoreAllMocks()
  db.close()
})

describe('createIncrementalScan 首次基线与跨重启', () => {
  it('首次没有锚点时不提前停止，未 commit 不落盘；自然末尾后提交并跨重启生效', () => {
    const first = scanOf()
    first.visit('pinned-old', true)
    first.visit('n1')
    first.visit('n2')
    expect(first.endPage()).toBe(false)
    first.visit('n3')
    expect(first.endPage({ endOfList: true })).toBe(false)
    // commit 之前不能写任何锚点
    expect(anchorsOf()).toBeNull()
    expect(first.commit()).toBe(true)
    // 置顶作品不进锚点
    expect(anchorsOf()).toEqual(['n1', 'n2', 'n3'])

    // 重启后的新实例：新作品在头部，按顺序遇到两个旧锚点后整页结束才停
    const second = scanOf()
    second.visit('n4')
    second.visit('n1')
    expect(second.endPage()).toBe(false)
    second.visit('n2')
    second.visit('n3')
    expect(second.endPage()).toBe(true)
  })

  it('首次无历史锚点时限额停在半路不能提交，翻到自然末尾后才建立基线', () => {
    const limited = scanOf()
    limited.visit('n1')
    limited.visit('n2')
    // 限额停在整页末尾，但还没到自然末尾、也没匹配到历史边界：不能写锚点
    expect(limited.endPage()).toBe(false)
    expect(limited.commit()).toBe(false)
    expect(anchorsOf()).toBeNull()

    // 下一轮仍无锚点，继续翻到自然末尾后提交；重复提交无效
    const untilEnd = scanOf()
    untilEnd.visit('n1')
    untilEnd.visit('n2')
    untilEnd.endPage()
    untilEnd.visit('n3')
    expect(untilEnd.endPage({ endOfList: true })).toBe(false)
    expect(untilEnd.commit()).toBe(true)
    expect(anchorsOf()).toEqual(['n1', 'n2', 'n3'])
    expect(untilEnd.commit()).toBe(false)
    // 基线之后按新锚点提前停止
    const next = scanOf()
    next.visit('n4')
    next.visit('n1')
    next.visit('n2')
    expect(next.endPage()).toBe(true)
  })

  it('没有完整处理过页面时 commit 不写盘', () => {
    const scan = scanOf()
    scan.visit('n1')
    expect(scan.commit()).toBe(false)
    expect(anchorsOf()).toBeNull()
  })
})

describe('createIncrementalScan 边界判定', () => {
  it('多条置顶出现在头部不会误停，置顶锚点也不参与判定', () => {
    seedAnchors(['a', 'b', 'c'])
    const scan = scanOf()
    // a 之前被置顶：即使命中所存锚点也不能停
    expect(runPage(scan, [['a', true], ['p2', true], 'n1', 'n2'])).toBe(false)
    // 非置顶流里遇到 b、c 两个锚点才停
    expect(runPage(scan, ['b', 'c'])).toBe(true)
  })

  it('单条锚点或只命中一条锚点不会停，自然末尾才提交', () => {
    seedAnchors(['old-only'])
    const scan = scanOf()
    expect(runPage(scan, ['old-only', 'n1'])).toBe(false)
    expect(runPage(scan, ['n2'])).toBe(false)
    expect(scan.endPage({ endOfList: true })).toBe(false)
    expect(scan.commit()).toBe(true)
    expect(anchorsOf()).toEqual(['old-only', 'n1', 'n2'])
  })

  it('锚点被删帖后仍可由其余锚点按顺序命中', () => {
    seedAnchors(['a', 'b', 'c', 'd'])
    const scan = scanOf()
    // b 已删：a 命中的一个，c 按顺序命中第二个 -> 到达边界
    expect(runPage(scan, ['n1', 'a', 'c'])).toBe(true)
    expect(anchorsOf()).toEqual(['a', 'b', 'c', 'd'])
  })

  it('跨页命中也只在整页处理完后返回 true', () => {
    seedAnchors(['a', 'b'])
    const scan = scanOf()
    expect(runPage(scan, ['n1', 'a'])).toBe(false)
    // 本页还没处理完时不能停
    scan.visit('b')
    expect(scan.endPage()).toBe(true)
  })

  it('重复取回同一作品只算一次，不重复进锚点也不重复计数', () => {
    const first = scanOf()
    first.visit('n1')
    first.visit('n1')
    first.visit('n2')
    first.endPage({ endOfList: true })
    expect(first.commit()).toBe(true)
    expect(anchorsOf()).toEqual(['n1', 'n2'])

    seedAnchors(['a', 'b'])
    const second = scanOf()
    // 同一个锚点重复出现不能算作两个命中的锚点
    expect(runPage(second, ['a', 'a', 'a'])).toBe(false)
    expect(runPage(second, ['b'])).toBe(true)
  })

  it('同一作品先以置顶取回、再以非置顶取回时，置顶那次不占用去重也不影响边界判定', () => {
    seedAnchors(['a', 'b'])
    const scan = scanOf()
    expect(runPage(scan, [['a', true], ['a', false], ['b', false]])).toBe(true)
  })

  it('只有该平台该创作者该 scope 的锚点生效', () => {
    seedAnchors(['a', 'b'], 'task:1')
    const syncScan = scanOf({ scope: 'sync' })
    expect(runPage(syncScan, ['a', 'b'])).toBe(false)
    const taskScan = scanOf({ scope: 'task:1' })
    expect(runPage(taskScan, ['a', 'b'])).toBe(true)
    const otherCreator = scanOf({ scope: 'task:1', secUid: 'sec_2' })
    expect(runPage(otherCreator, ['a', 'b'])).toBe(false)
    const otherPlatform = scanOf({ scope: 'task:1', platform: 'kuaishou' })
    expect(runPage(otherPlatform, ['a', 'b'])).toBe(false)
  })
})

describe('createIncrementalScan 全量、失败与截断', () => {
  it('全量模式绕过提前结束，自然末尾后仍更新锚点', () => {
    seedAnchors(['a', 'b'])
    const scan = scanOf({ fullSync: true })
    expect(runPage(scan, ['a', 'b'])).toBe(false)
    // 全量途中命中旧边界也不能提交
    expect(scan.commit()).toBe(false)
    expect(anchorsOf()).toEqual(['a', 'b'])
    expect(runPage(scan, ['c'])).toBe(false)
    expect(scan.endPage({ endOfList: true })).toBe(false)
    expect(scan.commit()).toBe(true)
    expect(anchorsOf()).toEqual(['a', 'b', 'c'])
  })

  it('下载失败或取消时 markIncomplete 阻止提交并保留旧锚点，下一轮还能重试', () => {
    seedAnchors(['a', 'b'])
    const scan = scanOf()
    expect(runPage(scan, ['n1', 'a', 'b'])).toBe(true)
    scan.markIncomplete('download-failed')
    expect(scan.commit()).toBe(false)
    expect(anchorsOf()).toEqual(['a', 'b'])

    // 下次同步仍能走到同一边界，n1 在上面会再次被取回重试
    const retry = scanOf()
    expect(runPage(retry, ['n1', 'a', 'b'])).toBe(true)
    expect(retry.commit()).toBe(true)
    expect(anchorsOf()).toEqual(['n1', 'a', 'b'])
  })

  it('页中截断不能被当成完整一页，且不能提交', () => {
    seedAnchors(['a', 'b'])
    const truncatedScan = scanOf()
    truncatedScan.visit('n1')
    truncatedScan.visit('a')
    truncatedScan.visit('b')
    expect(truncatedScan.endPage({ truncated: true })).toBe(false)
    truncatedScan.markIncomplete('limit')
    expect(truncatedScan.commit()).toBe(false)
    expect(anchorsOf()).toEqual(['a', 'b'])

    // 只有 truncated 标记、未 markIncomplete 也不能提交
    const onlyTruncated = scanOf()
    onlyTruncated.visit('a')
    onlyTruncated.visit('b')
    expect(onlyTruncated.endPage({ truncated: true })).toBe(false)
    expect(onlyTruncated.commit()).toBe(false)
    expect(anchorsOf()).toEqual(['a', 'b'])
  })

  it('已有可靠锚点时，限额停在锚点之前不覆盖旧锚点', () => {
    seedAnchors(['a', 'b', 'c'])
    const limited = scanOf()
    expect(runPage(limited, ['n1', 'n2'])).toBe(false)
    // 没有走到旧边界也没有自然末尾：不能把顶部新作品写成新锚点，否则中间未覆盖的新作品会被跳过
    expect(limited.commit()).toBe(false)
    expect(anchorsOf()).toEqual(['a', 'b', 'c'])

    // 下一轮继续往下翻，命中旧锚点后才更新
    const next = scanOf()
    expect(runPage(next, ['n1', 'n2', 'a', 'b'])).toBe(true)
    expect(next.commit()).toBe(true)
    expect(anchorsOf()).toEqual(['n1', 'n2', 'a', 'b'])
  })

  it('旧锚点全被删导致无法命中时继续翻到自然末尾后更新锚点', () => {
    seedAnchors(['a', 'b'])
    const scan = scanOf()
    expect(runPage(scan, ['x', 'y'])).toBe(false)
    expect(scan.endPage({ endOfList: true })).toBe(false)
    expect(scan.commit()).toBe(true)
    expect(anchorsOf()).toEqual(['x', 'y'])
  })

  it('锚点只保留最新 10 条', () => {
    const scan = scanOf()
    for (let i = 0; i < 15; i++) scan.visit(`n${i}`)
    scan.endPage({ endOfList: true })
    expect(scan.commit()).toBe(true)
    expect(anchorsOf()).toEqual(Array.from({ length: 10 }, (_, i) => `n${i}`))
  })
})

describe('createIncrementalScan 旧库、损坏状态与并发写入', () => {
  it('旧库已有作品但没有任何成功锚点时不依赖旧下载记录误停', () => {
    db.exec('CREATE TABLE posts (aweme_id TEXT PRIMARY KEY, sec_uid TEXT)')
    db.exec("INSERT INTO posts (aweme_id, sec_uid) VALUES ('n1', 'sec_1'), ('n2', 'sec_1')")
    const scan = scanOf()
    // 即使库里已有这些作品，没有可靠锚点时也要继续翻到自然末尾
    expect(runPage(scan, ['n1', 'n2'])).toBe(false)
    expect(runPage(scan, ['n3'])).toBe(false)
    expect(scan.endPage({ endOfList: true })).toBe(false)
    expect(scan.commit()).toBe(true)
    expect(anchorsOf()).toEqual(['n1', 'n2', 'n3'])
  })

  it('锚点状态损坏时按无锚点继续，不抛错，之后可恢复覆盖', () => {
    db.exec(`
      CREATE TABLE ${TABLE} (
        platform TEXT NOT NULL, sec_uid TEXT NOT NULL, scope TEXT NOT NULL,
        anchors TEXT NOT NULL, updated_at INTEGER NOT NULL,
        PRIMARY KEY (platform, sec_uid, scope)
      )
    `)
    db.prepare(`INSERT INTO ${TABLE} VALUES (?, ?, ?, ?, ?)`).run(
      'douyin', 'sec_1', 'default', '{oops', 1
    )
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const scan = scanOf()
    expect(runPage(scan, ['a', 'b'])).toBe(false)
    expect(scan.endPage({ endOfList: true })).toBe(false)
    expect(scan.commit()).toBe(true)
    expect(anchorsOf()).toEqual(['a', 'b'])
  })

  it('不同任务策略（scope）互不覆盖', () => {
    const syncScan = scanOf({ scope: 'sync' })
    const taskScan = scanOf({ scope: 'task:9' })
    syncScan.visit('s1')
    syncScan.visit('s2')
    syncScan.endPage({ endOfList: true })
    taskScan.visit('t1')
    taskScan.visit('t2')
    taskScan.endPage({ endOfList: true })
    expect(syncScan.commit()).toBe(true)
    expect(taskScan.commit()).toBe(true)
    expect(anchorsOf('sync')).toEqual(['s1', 's2'])
    expect(anchorsOf('task:9')).toEqual(['t1', 't2'])
  })

  it('同一 scope 并发提交时旧扫描不能回写覆盖新锚点', () => {
    seedAnchors(['a', 'b'], 'sync')
    const left = scanOf({ scope: 'sync' })
    const right = scanOf({ scope: 'sync' })
    expect(runPage(left, ['x1', 'a', 'b'])).toBe(true)
    expect(runPage(right, ['y1', 'a', 'b'])).toBe(true)
    expect(left.commit()).toBe(true)
    // right 创建时读到的 revision 已被 left 推进：放弃写入，不回滚成旧锚点
    expect(right.commit()).toBe(false)
    expect(anchorsOf('sync')).toEqual(['x1', 'a', 'b'])
    // 后续扫描仍能按最新写入的锚点提前停止
    const next = scanOf({ scope: 'sync' })
    expect(runPage(next, ['z1', 'x1', 'a'])).toBe(true)
  })

  it('写盘失败时返回 false 并保留旧锚点', () => {
    seedAnchors(['a', 'b'])
    db.exec(
      `CREATE TRIGGER block_write BEFORE UPDATE ON ${TABLE} BEGIN SELECT RAISE(ABORT, 'blocked'); END`
    )
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const scan = scanOf()
    expect(runPage(scan, ['n1', 'a', 'b'])).toBe(true)
    expect(scan.commit()).toBe(false)
    expect(anchorsOf()).toEqual(['a', 'b'])
  })

  it('平台无效时抛出错误，空 secUid 不写盘', () => {
    expect(() =>
      createIncrementalScan({ platform: 'unknown' as never, secUid: 'sec_1' })
    ).toThrow()
    const scan = scanOf({ secUid: '' })
    scan.visit('a')
    scan.endPage({ endOfList: true })
    expect(scan.commit()).toBe(false)
    expect(anchorsOf()).toBeNull()
  })
})
