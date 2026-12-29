import type { PostDetailFilter, SharePageDetail, UserProfileFilter } from 'polydl'
import {
  fetchUserProfileBySecUid,
  fetchUserProfileSmart,
  fetchVideoDetail,
  getDouyinHandler,
  parseDouyinUrl
} from '../douyin/client'
import { fetchGuarded } from '../douyin/page'
import { fetchProtected } from '../douyin/protected-api'
import type {
  CollectedAweme,
  DouyinAccount,
  DouyinCollect,
  DouyinLink,
  DouyinUserInfo,
  DouyinVideoInfo,
  CollectionOptions,
  PagingOptions,
  ScriptApi
} from './types'

/**
 * 脚本可用的抖音接口。除 uncollect 会取消收藏外，其余都是只读。
 *
 * 收藏 / 收藏夹这些接口没有 sec_uid 参数，抖音是按 cookie 判断「我」是谁的，
 * 所以那部分拿到的一律是当前登录账号自己的数据。
 */

/** 翻页之间的默认间隔，连续请求容易触发风控；脚本可按接口用 options.intervalMs 覆盖 */
const DEFAULT_PAGE_INTERVAL_MS = 1500

/** 只读收藏类接口：直连优先，被拦时退回页面上下文（见 ../douyin/protected-api.ts） */
const COLLECTS_PATH = '/aweme/v1/web/collects/list/'
const COLLECTS_VIDEO_PATH = '/aweme/v1/web/collects/video/list/'
const COLLECTION_PATH = '/aweme/v1/web/aweme/listcollection/'
/** 收藏 / 取消收藏（写操作）：直连缺 bd-ticket-guard 签名会直接废掉会话，必须走页面上下文 */
const COLLECT_PATH = '/aweme/v1/web/aweme/collect/'

/** 每页条数。抖音对这几个接口的上限就是 20，填 50 会直接返回 status_code=5 */
const PAGE_SIZE = 20
const MAX_PAGES = 200

/** 抖音接口返回里作品列表的形状，只取脚本用得上的字段 */
interface RawAweme {
  aweme_id?: string | number
  desc?: string
  create_time?: number
  author?: { nickname?: string; sec_uid?: string }
}

interface RawCollect {
  collects_id?: string | number
  collects_name?: string
  total_number?: number
}

function requireHandler(): NonNullable<ReturnType<typeof getDouyinHandler>> {
  const handler = getDouyinHandler()
  if (!handler) {
    throw new Error('未配置抖音 Cookie，请先在「设置 - 账号」里登录后再运行')
  }
  return handler
}

/**
 * 解析脚本传进来的翻页间隔。
 * 脚本是用户自己写的，值可能是任何东西：非有限数一律回落到默认值，负数按 0 处理。
 * 允许 0（完全不等待），风控风险由脚本作者自己承担。
 */
function resolveInterval(options?: PagingOptions): number {
  const ms = options?.intervalMs
  if (ms === undefined) return DEFAULT_PAGE_INTERVAL_MS
  return Number.isFinite(ms) ? Math.max(0, ms) : DEFAULT_PAGE_INTERVAL_MS
}

/** 解析条数上限：省略、非有限数或不大于 0 都按不限（0）处理 */
function resolveLimit(options?: CollectionOptions): number {
  const limit = options?.limit
  return limit !== undefined && Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 0
}

/** 收藏、收藏夹作品、作者作品列表返回的都是 aweme_list，抽取逻辑共用 */
function toCollectedAwemes(raw: Record<string, unknown>): CollectedAweme[] {
  const list = (raw.aweme_list ?? []) as RawAweme[]
  return list
    .filter((item) => item.aweme_id)
    .map((item) => ({
      awemeId: String(item.aweme_id),
      desc: item.desc ?? '',
      nickname: item.author?.nickname ?? '',
      secUid: item.author?.sec_uid ?? '',
      createTime: Number(item.create_time ?? 0)
    }))
}

/** 有 cookie 时是 PostDetailFilter，无 cookie 会回落到分享页，两种形状都要认 */
function isDetailFilter(detail: PostDetailFilter | SharePageDetail): detail is PostDetailFilter {
  return typeof (detail as PostDetailFilter).toAwemeData === 'function'
}

function toVideoInfo(detail: PostDetailFilter | SharePageDetail): DouyinVideoInfo {
  if (!isDetailFilter(detail)) {
    return {
      awemeId: detail.awemeId,
      desc: detail.desc ?? '',
      createTime: detail.createTime ?? 0,
      duration: detail.video?.duration ?? null,
      // 分享页不返回 aweme_type，只能按有没有图片粗判
      awemeType: detail.images?.length ? null : 0,
      cover: detail.video?.cover?.[0] ?? null,
      videoUrl: detail.video?.playAddr?.[0] ?? null,
      images: detail.images?.map((image) => image.urlList[0]) ?? null,
      author: {
        secUid: detail.author?.secUid ?? '',
        nickname: detail.author?.nickname ?? '',
        uid: detail.author?.uid ?? null,
        uniqueId: null
      },
      stats: {
        digg: detail.statistics?.diggCount ?? null,
        comment: detail.statistics?.commentCount ?? null,
        collect: detail.statistics?.collectCount ?? null,
        share: detail.statistics?.shareCount ?? null
      },
      hashtags: []
    }
  }

  // createTime 的 getter 返回的是格式化后的字符串，原始秒级时间戳要从 raw 里取
  const raw = detail.toRaw() as { aweme_detail?: { create_time?: number } }

  return {
    awemeId: detail.awemeId ?? '',
    desc: detail.desc ?? '',
    createTime: Number(raw.aweme_detail?.create_time ?? 0),
    duration: detail.duration,
    awemeType: detail.awemeType,
    cover: detail.cover,
    videoUrl: detail.videoPlayAddr?.[0] ?? null,
    images: detail.images,
    author: {
      secUid: detail.secUserId ?? '',
      nickname: detail.nickname ?? '',
      uid: detail.uid,
      uniqueId: detail.uniqueId
    },
    stats: {
      digg: detail.diggCount,
      comment: detail.commentCount,
      collect: detail.collectCount,
      share: detail.shareCount
    },
    hashtags: detail.hashtagNames ?? []
  }
}

function toUserInfo(profile: UserProfileFilter): DouyinUserInfo {
  return {
    secUid: profile.secUserId ?? '',
    uid: profile.uid,
    nickname: profile.nickname ?? '',
    signature: profile.signature ?? '',
    avatar: profile.avatarUrl,
    uniqueId: profile.uniqueId,
    shortId: profile.shortId,
    followerCount: profile.followerCount,
    followingCount: profile.followingCount,
    awemeCount: profile.awemeCount,
    totalFavorited: profile.totalFavorited
  }
}

/**
 * 构造 api.douyin。
 *
 * @param sleep 可被「停止」中断的等待，用于翻页间隔
 * @param throwIfCancelled 已请求停止时抛出，避免翻页翻到一半停不下来
 */
export function createDouyinApi(
  sleep: (ms: number) => Promise<void>,
  throwIfCancelled: () => void
): ScriptApi['douyin'] {
  /**
   * 把分页生成器读完。
   * 生成器在 yield 处挂起，所以这里的 sleep 就落在两次请求之间。
   * interval 传 0 关掉 polydl 自己的等待——它不响应「停止」。
   */
  async function drain<P extends { toRaw: () => Record<string, unknown> }, T>(
    pages: AsyncGenerator<P, void, unknown>,
    take: (raw: Record<string, unknown>) => T[],
    limit = 0,
    intervalMs = DEFAULT_PAGE_INTERVAL_MS
  ): Promise<T[]> {
    const out: T[] = []
    for await (const page of pages) {
      throwIfCancelled()
      out.push(...take(page.toRaw()))
      if (limit > 0 && out.length >= limit) return out.slice(0, limit)
      await sleep(intervalMs)
    }
    return out
  }

  /**
   * 翻完受保护接口的全部分页。
   * polydl 没有这几个接口的翻页封装，所以分页逻辑得自己写：读 has_more 与 cursor，逐页累加。
   * limit > 0 时凑够条数就停，不再翻后面的页。
   */
  async function drainPage<T>(
    path: string,
    extraParams: Record<string, string | number>,
    method: 'GET' | 'POST',
    take: (raw: Record<string, unknown>) => T[],
    intervalMs = DEFAULT_PAGE_INTERVAL_MS,
    limit = 0
  ): Promise<T[]> {
    const out: T[] = []
    let cursor = 0
    // 记下用过的游标，重复出现就说明翻不动了，直接停，避免原地打转刷接口。
    // 不能用「游标必须递增」来判断——收藏接口的 cursor 是递减的时间戳，
    // 而收藏夹列表的是递增偏移量，两种都得认。
    const usedCursors = new Set<number>([0])

    for (let page = 0; page < MAX_PAGES; page++) {
      throwIfCancelled()
      const raw = await fetchProtected(path, { ...extraParams, cursor, count: PAGE_SIZE }, method)
      out.push(...take(raw))
      if (limit > 0 && out.length >= limit) return out.slice(0, limit)

      if (!raw.has_more) break
      const next = Number(raw.cursor ?? raw.max_cursor ?? 0)
      if (!Number.isFinite(next) || next === 0 || usedCursors.has(next)) break
      usedCursors.add(next)
      cursor = next

      await sleep(intervalMs)
    }

    return out
  }

  return {
    me: async (): Promise<DouyinAccount> => {
      const user = await requireHandler().fetchQueryUser()
      const uid = user.userUid || null
      return { uid, uniqueId: user.userUniqueId || null, loggedIn: !!uid }
    },

    video: async (urlOrAwemeId: string): Promise<DouyinVideoInfo> => {
      const detail = await fetchVideoDetail(urlOrAwemeId.trim())
      if (!detail) throw new Error(`拿不到作品信息：${urlOrAwemeId}`)
      return toVideoInfo(detail)
    },

    user: async (urlOrSecUid: string): Promise<DouyinUserInfo> => {
      const input = urlOrSecUid.trim()
      // 链接走完整解析（能处理短链），否则当作 sec_uid 直接请求
      const profile = /^https?:\/\//i.test(input)
        ? await fetchUserProfileSmart(input)
        : await fetchUserProfileBySecUid(input)
      if (!profile) throw new Error(`拿不到作者资料：${input}（可能是广告号或已注销）`)
      return toUserInfo(profile as UserProfileFilter)
    },

    userVideos: async (
      secUid: string,
      limit = 0,
      options?: PagingOptions
    ): Promise<CollectedAweme[]> =>
      drain(
        requireHandler().fetchUserPostVideos(secUid.trim(), { interval: 0 }),
        toCollectedAwemes,
        limit,
        resolveInterval(options)
      ),

    parseUrl: async (url: string): Promise<DouyinLink> => {
      const { type, id } = await parseDouyinUrl(url.trim())
      return { type, id }
    },

    // 下面几个只读收藏接口直连优先，被拦时退回页面上下文；uncollect 写操作直接走页面上下文
    collects: async (options?: PagingOptions): Promise<DouyinCollect[]> =>
      drainPage(
        COLLECTS_PATH,
        {},
        'GET',
        (raw) =>
          ((raw.collects_list ?? []) as RawCollect[])
            .filter((item) => item.collects_id)
            .map((item) => ({
              id: String(item.collects_id),
              name: item.collects_name ?? '',
              total: item.total_number ?? 0
            })),
        resolveInterval(options)
      ),

    collectsVideos: async (
      collectsId: string,
      options?: PagingOptions
    ): Promise<CollectedAweme[]> =>
      drainPage(
        COLLECTS_VIDEO_PATH,
        { collects_id: collectsId },
        'GET',
        toCollectedAwemes,
        resolveInterval(options)
      ),

    // listcollection 只认 POST，用 GET 会返回 404 Unsupported path(Janus)
    collectionVideos: async (options?: CollectionOptions): Promise<CollectedAweme[]> =>
      drainPage(
        COLLECTION_PATH,
        {},
        'POST',
        toCollectedAwemes,
        resolveInterval(options),
        resolveLimit(options)
      ),

    uncollect: async (awemeId: string): Promise<void> => {
      throwIfCancelled()
      await fetchGuarded(COLLECT_PATH, {}, 'POST', {
        action: 0,
        aweme_id: awemeId.trim(),
        aweme_type: 0
      })
    }
  }
}
