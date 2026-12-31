import { BrowserWindow } from 'electron'
import { join } from 'path'
import { DouyinDownloader } from 'polydl'
import {
  getUserById,
  getSetting,
  createPost,
  getPostByAwemeId,
  updateUserSyncStatus
} from '../../database'
import { convertFolderImagesToJpg } from './downloader'
import { validateDownloadFolder, cleanupFailedDownload, expectsMusic } from './validator'
import { emitPostDownloaded } from '../scripts/emit'
import { track } from '../telemetry'
import { getDownloadPath } from '../media'
import { diagnoseUserPost } from '../douyin/client'
import { recordDouyinRisk } from '../douyin/risk-alert'
import { withOriginalVideo } from '../douyin/jingxuan'
import { fetchUserPostPages } from '../douyin/user-post'
import { downloadFromPool, lookupPool, sharePostList } from '../pool/share'
import { emitPanelProgress } from '../panel/progress'
import { isBackfillLimitMode } from './limit-mode'
import { createIncrementalScan } from './incremental'
import { normalizeCreatorPlatform } from '../../../shared/platforms'

import { downloadBilibiliCreator, lockedNote, readBilibiliConcurrency } from '../bilibili/download'
import { downloadKuaishouCreator, readKuaishouConcurrency } from '../kuaishou/download'
import { emitSyncLog, type SyncLogCounts, type SyncLogLevel, type SyncLogSource } from '../sync-log'

/** 平台置顶标记：与 toAwemeDataList() 同顺序取原始 aweme_list[i].is_top */
function pinnedFlagsOfPage(page: { toRaw?: () => unknown }): boolean[] {
  try {
    const raw =
      typeof page.toRaw === 'function'
        ? (page.toRaw() as { aweme_list?: unknown } | undefined)
        : undefined
    const list = raw?.aweme_list
    if (!Array.isArray(list)) return []
    return list.map((item) => {
      const flag = (item as { is_top?: unknown } | null)?.is_top
      return flag === 1 || flag === true || flag === '1'
    })
  } catch {
    return []
  }
}

/** 同步触发来源：手动 / 定时调度 */
export type SyncSource = 'manual' | 'schedule'
/** 同步日志里的触发来源：手动 / 定时 / 批量同步 */
export type SyncTrigger = SyncSource | 'batch'

export interface SyncProgress {
  userId: number
  status: 'syncing' | 'completed' | 'failed' | 'stopped'
  nickname: string
  currentVideo: number
  totalVideos: number
  downloadedCount: number
  skippedCount: number
  /** 本次已从平台获取的作品数（含已下载而跳过的） */
  fetchedCount: number
  message: string
}

interface SyncState {
  abort: boolean
}

/** 一次同步的最终结果。失败不抛出而是收敛在这里，调用方（调度器 / IPC）据此记录日志 */
export interface UnavailableWork {
  id: string
  reason: string
}

export interface SyncResult {
  status: 'completed' | 'cancelled' | 'failed'
  downloaded: number
  skipped: number
  error?: string
  /** 本次从平台确证的永久失效作品数（未下载、未计成功，也未阻断锚点） */
  unavailable?: number
  /** 永久失效作品列表，便于调用方/日志排查；不计入下载失败 */
  unavailableItems?: UnavailableWork[]
}

const runningSyncs: Map<number, SyncState> = new Map()

export interface StartUserSyncOptions {
  /** 遥测 / 既有调用方使用：手动或定时 */
  source?: SyncSource
  /** 同步日志来源；批量同步传 'batch'，不传则跟随 source */
  trigger?: SyncTrigger
  /** 手动强制全量：true 时绕过增量提前结束；默认（缺省/false）增量 */
  fullSync?: boolean
}

interface UserSyncLogInput {
  userId: number
  nickname: string
  trigger: SyncTrigger
  stage: string
  level: SyncLogLevel
  message: string
  counts?: SyncLogCounts
}

function logUserSync(input: UserSyncLogInput): void {
  emitSyncLog({
    scope: 'user',
    userId: input.userId,
    userNickname: input.nickname,
    source: input.trigger as SyncLogSource,
    level: input.level,
    stage: input.stage,
    message: input.message,
    counts: input.counts
  })
}

function sendProgress(progress: SyncProgress): void {
  const windows = BrowserWindow.getAllWindows()
  for (const win of windows) {
    if (!win.isDestroyed()) win.webContents.send('sync:progress', progress)
  }
  try {
    emitPanelProgress('sync', progress)
  } catch (error) {
    console.error('[Syncer] 转发进度失败:', error)
  }
}

export async function startUserSync(
  userId: number,
  options: StartUserSyncOptions = {}
): Promise<SyncResult> {
  const source: SyncSource = options.source ?? 'manual'
  const trigger: SyncTrigger = options.trigger ?? source
  const fullSync = options.fullSync === true
  console.log(`[Syncer] Starting sync for user ID: ${userId}`)

  const user = getUserById(userId)
  if (!user) {
    console.log(`[Syncer] User not found: ${userId}`)
    throw new Error('用户不存在')
  }
  console.log(`[Syncer] Found user: ${user.nickname}`)

  if (runningSyncs.has(userId)) {
    console.log(`[Syncer] User ${user.nickname} is already syncing`)
    throw new Error('该用户正在同步中')
  }

  const platform = normalizeCreatorPlatform(user.platform)
  if (platform === 'bilibili' || platform === 'kuaishou') {
    return syncPlatformUser(user, source, trigger, platform, fullSync)
  }

  const cookie = getSetting('douyin_cookie')
  if (!cookie) {
    console.log(`[Syncer] Cookie not configured`)
    updateUserSyncStatus(userId, 'error', undefined, {
      fetched: 0,
      downloaded: 0,
      outcome: 'failed'
    })
    logUserSync({
      userId,
      nickname: user.nickname,
      trigger,
      level: 'error',
      stage: 'sync-failed',
      message: '同步失败: 请先配置抖音 Cookie',
      counts: { success: 0, skipped: 0, fetched: 0 }
    })
    throw new Error('请先配置抖音 Cookie')
  }
  console.log(`[Syncer] Cookie found, length: ${cookie.length}`)

  const globalMaxDownloadCount = Math.max(0, parseInt(getSetting('max_download_count') || '0') || 0)
  const videoConcurrency = Math.max(
    1,
    parseInt(getSetting('video_download_concurrency') || '3') || 3
  )

  const downloadPath = getDownloadPath()
  const userPath = join(downloadPath, user.sec_uid)

  const maxDownloadCount =
    user.max_download_count > 0 ? user.max_download_count : globalMaxDownloadCount

  let downloadedCount = 0
  let skippedCount = 0
  let fetchedCount = 0
  let failedDownloads = 0
  let unavailableCount = 0
  const unavailableItems: UnavailableWork[] = []
  let finishStatus: 'completed' | 'cancelled' | 'failed' = 'failed'
  let failureMessage: string | undefined

  try {
    runningSyncs.set(userId, { abort: false })
    updateUserSyncStatus(userId, 'syncing')
    logUserSync({
      userId,
      nickname: user.nickname,
      trigger,
      level: 'info',
      stage: 'sync-start',
      message: '开始同步'
    })
    console.log(`[Syncer] Sending initial progress for ${user.nickname}`)
    sendProgress({
      userId,
      status: 'syncing',
      nickname: user.nickname,
      currentVideo: 0,
      totalVideos: 0,
      downloadedCount: 0,
      skippedCount: 0,
      fetchedCount: 0,
      message: `正在获取 ${user.nickname} 的作品列表...`
    })

    const downloader = new DouyinDownloader({
      cookie,
      downloadPath: userPath,
      naming: '{aweme_id}',
      folderize: true,
      cover: true,
      music: true,
      desc: true
    })

    // 「只看最新 N 个」时翻页只拉 N 个；「补齐」时不限翻页，靠下面凑够 N 个新作品后 break
    const maxCounts = maxDownloadCount > 0 && !isBackfillLimitMode() ? maxDownloadCount : 0
    const syncState = runningSyncs.get(userId)
    console.log(`[Syncer] maxCounts: ${maxCounts}, sec_uid: ${user.sec_uid}`)

    interface VideoToDownload {
      awemeId: string
      awemeData: {
        awemeId?: string
        nickname?: string
        caption?: string
        desc?: string
        descRaw?: string
        awemeType?: number
        createTime?: string
        musicStatus?: number
        musicPlayUrl?: string
        /** polydl 从作品状态返回的结构化标记；用于确认作品是否已永久不可用 */
        isProhibited?: boolean
      }
    }
    const videosToDownload: VideoToDownload[] = []
    // 共享计划：翻到的作品列表整体上传到共享池
    const listed: Parameters<typeof sharePostList>[1] = []
    const seen = new Set<string>()

    const scan = createIncrementalScan({
      platform: 'douyin',
      secUid: user.sec_uid,
      fullSync,
      scope: 'sync'
    })
    // 共享池“完整列表”标记：只有真正翻到平台末页且未受下载上限限制时才为 true
    let platformEndOfList = false

    console.log(`[Syncer] Starting to fetch videos for ${user.nickname}`)
    // 直连优先，被 Argus 拦（403「Uifid Not Found」）时自动补 uifid 或改走页面上下文
    for await (const postFilter of fetchUserPostPages(user.sec_uid, { maxCounts })) {
      if (syncState?.abort) {
        scan.markIncomplete('cancelled')
        break
      }
      // 风控时抖音有两种返回，polydl 都不会抛错，不检查就会被当成「无新作品」并更新 last_sync_at：
      // - HTTP 403 + 非 JSON 响应体：解析不出 status_code，statusCode 为 null
      // - status_code≠0 且 aweme_list 为空的合法 JSON
      if (postFilter.statusCode === null) {
        const detail = await diagnoseUserPost(user.sec_uid)
        recordDouyinRisk(detail)
        scan.markIncomplete('risk')
        throw new Error(
          `抖音接口没有返回有效 JSON（${detail}），多半是被风控拦截，请重新登录后重试`
        )
      }
      if (postFilter.statusCode !== 0) {
        recordDouyinRisk(`抖音接口返回 status_code=${postFilter.statusCode}`)
        scan.markIncomplete('risk')
        throw new Error(
          `抖音接口返回 status_code=${postFilter.statusCode}，通常是 Cookie 失效或触发风控，请重新登录后重试`
        )
      }

      const awemeList = postFilter.toAwemeDataList()
      const pinnedFlags = pinnedFlagsOfPage(postFilter)
      listed.push(...awemeList)
      let pageTruncated = false
      let hitLimit = false
      for (let i = 0; i < awemeList.length; i++) {
        if (syncState?.abort) {
          pageTruncated = true
          break
        }
        const awemeData = awemeList[i]
        const awemeId = awemeData.awemeId
        // 增量扫描：排除本地已有和去重之前，按平台返回顺序上报每个实际取回的作品
        if (awemeId) scan.visit(awemeId, pinnedFlags[i] === true)

        if (!awemeId || seen.has(awemeId)) continue
        seen.add(awemeId)
        fetchedCount++

        const existing = getPostByAwemeId(awemeId)
        if (existing) {
          skippedCount++
          if (skippedCount % 20 === 0) {
            sendProgress({
              userId,
              status: 'syncing',
              nickname: user.nickname,
              currentVideo: downloadedCount,
              totalVideos: maxDownloadCount || user.aweme_count,
              downloadedCount,
              skippedCount,
              fetchedCount,
              message: `已获取 ${fetchedCount} 个作品，跳过 ${skippedCount} 个已下载...`
            })
          }
          continue
        }

        // 只认 polydl 暴露的结构化永久状态：禁止/异常私密状态。
        // CDN 404、超时、校验失败等都不在这里判死，仍按临时失败阻断锚点。
        const unavailableReason = douyinUnavailableReason(awemeData)
        if (unavailableReason) {
          unavailableCount++
          unavailableItems.push({ id: awemeId, reason: unavailableReason })
          console.warn(`[Syncer] 作品已永久不可用，记录警告并跳过 ${awemeId}：${unavailableReason}`)
          continue
        }

        videosToDownload.push({ awemeId, awemeData })

        if (maxDownloadCount > 0 && videosToDownload.length >= maxDownloadCount) {
          // 本页还有未取回的作品才算页中截断；恰好到页尾仍是完整一页
          if (i < awemeList.length - 1) pageTruncated = true
          hitLimit = true
          break
        }
      }

      if (syncState?.abort) {
        scan.endPage({ truncated: true })
        scan.markIncomplete('cancelled')
        break
      }

      // 整页取回并处理完之后才判定是否到达历史边界；页中截断不参与边界判定
      let stopPaging = false
      if (pageTruncated) {
        scan.endPage({ truncated: true })
        scan.markIncomplete('limit')
      } else {
        stopPaging = scan.endPage({ endOfList: postFilter.hasMore === false })
        if (postFilter.hasMore === false) platformEndOfList = true
      }

      sendProgress({
        userId,
        status: 'syncing',
        nickname: user.nickname,
        currentVideo: downloadedCount,
        totalVideos: maxDownloadCount || user.aweme_count,
        downloadedCount,
        skippedCount,
        fetchedCount,
        message: `已获取 ${fetchedCount} 个作品...`
      })

      if (pageTruncated) break
      if (hitLimit) break
      if (stopPaging) break
    }

    // 共享池“完整列表”只在平台真实末页且无下载上限时为 true；增量提前停止、限额截断、取消都不算完整
    if (!syncState?.abort) {
      sharePostList(user.sec_uid, listed, platformEndOfList && maxDownloadCount === 0)
    }

    if (unavailableCount > 0) {
      const detail = unavailableItems
        .slice(0, 10)
        .map((item) => `${item.id}（${item.reason}）`)
        .join('、')
      logUserSync({
        userId,
        nickname: user.nickname,
        trigger,
        level: 'warn',
        stage: 'sync-unavailable',
        message: `发现 ${unavailableCount} 个作品永久失效，已记录并跳过：${detail}${unavailableItems.length > 10 ? ' 等' : ''}`,
        counts: { fetched: fetchedCount, skipped: skippedCount, failed: unavailableCount }
      })
    }

    if (syncState?.abort) {
      scan.markIncomplete('cancelled')
      finishStatus = 'cancelled'
      updateUserSyncStatus(userId, 'idle', undefined, {
        fetched: fetchedCount,
        downloaded: downloadedCount,
        outcome: 'cancelled'
      })
      logUserSync({
        userId,
        nickname: user.nickname,
        trigger,
        level: 'warn',
        stage: 'sync-cancelled',
        message: '同步已取消',
        counts: { success: downloadedCount, skipped: skippedCount, fetched: fetchedCount }
      })
      sendProgress({
        userId,
        status: 'stopped',
        nickname: user.nickname,
        currentVideo: downloadedCount,
        totalVideos: 0,
        downloadedCount,
        skippedCount,
        fetchedCount,
        message: '同步已取消'
      })
      return {
        status: finishStatus,
        downloaded: downloadedCount,
        skipped: skippedCount,
        unavailable: unavailableCount,
        unavailableItems
      }
    }

    logUserSync({
      userId,
      nickname: user.nickname,
      trigger,
      level: 'info',
      stage: 'sync-fetch',
      message: `已获取 ${fetchedCount} 个作品，其中 ${skippedCount} 个已下载`,
      counts: { fetched: fetchedCount, skipped: skippedCount }
    })

    console.log(
      `[Syncer] Fetch complete. Videos to download: ${videosToDownload.length}, skipped: ${skippedCount}`
    )

    if (videosToDownload.length === 0) {
      console.log(`[Syncer] No new videos to download for ${user.nickname}`)
      // 仅当无失败/取消/截断且已到自然末尾或历史边界时才会写盘，其余由 scan 内部拒绝
      scan.commit()
      finishStatus = 'completed'
      const now = Math.floor(Date.now() / 1000)
      updateUserSyncStatus(userId, 'idle', now, {
        fetched: fetchedCount,
        downloaded: 0,
        outcome: 'completed'
      })
      logUserSync({
        userId,
        nickname: user.nickname,
        trigger,
        level: 'success',
        stage: 'sync-done',
        message: `同步完成，零新增，跳过 ${skippedCount} 个已下载`,
        counts: { success: 0, skipped: skippedCount, fetched: fetchedCount }
      })
      sendProgress({
        userId,
        status: 'completed',
        nickname: user.nickname,
        currentVideo: 0,
        totalVideos: 0,
        downloadedCount: 0,
        skippedCount,
        fetchedCount,
        message: `${user.nickname} 无新作品，跳过 ${skippedCount} 个已下载`
      })
      return {
        status: finishStatus,
        downloaded: downloadedCount,
        skipped: skippedCount,
        unavailable: unavailableCount,
        unavailableItems
      }
    }

    // 共享计划：先一次查出哪些作品池里有，只对这些走共享池
    const inPool = await lookupPool(videosToDownload.map((v) => v.awemeId))
    const totalToDownload = videosToDownload.length
    const batchSize = videoConcurrency
    const batchDelayMs = 3000

    logUserSync({
      userId,
      nickname: user.nickname,
      trigger,
      level: 'info',
      stage: 'sync-download',
      message: `开始下载 ${totalToDownload} 个新作品`,
      counts: { fetched: fetchedCount, skipped: skippedCount, total: totalToDownload }
    })

    sendProgress({
      userId,
      status: 'syncing',
      nickname: user.nickname,
      currentVideo: 0,
      totalVideos: totalToDownload,
      downloadedCount: 0,
      skippedCount,
      fetchedCount,
      message: `开始下载 ${totalToDownload} 个视频...`
    })

    for (let i = 0; i < videosToDownload.length; i += batchSize) {
      if (syncState?.abort) break

      const batch = videosToDownload.slice(i, i + batchSize)
      const batchNum = Math.floor(i / batchSize) + 1
      const totalBatches = Math.ceil(videosToDownload.length / batchSize)

      sendProgress({
        userId,
        status: 'syncing',
        nickname: user.nickname,
        currentVideo: downloadedCount,
        totalVideos: totalToDownload,
        downloadedCount,
        skippedCount,
        fetchedCount,
        message: `正在下载第 ${batchNum}/${totalBatches} 批...`
      })

      const batchResults = await Promise.all(
        batch.map(async ({ awemeId, awemeData }) => {
          if (syncState?.abort) return false

          try {
            const expectMusic = expectsMusic(awemeData)

            const folderPath = join(userPath, awemeId)

            // 共享池里有就从池里下；否则开启精选接口时先下原画。校验失败后的重试用原数据，即回退
            if (!(inPool.has(awemeId) && (await downloadFromPool(awemeId, folderPath)))) {
              await downloader.createDownloadTasks(await withOriginalVideo(awemeData), userPath)
            }

            // Validate download
            if (!validateDownloadFolder(folderPath, awemeData.awemeType || 0, expectMusic)) {
              cleanupFailedDownload(folderPath)
              await downloader.createDownloadTasks(awemeData, userPath)

              if (!validateDownloadFolder(folderPath, awemeData.awemeType || 0, expectMusic)) {
                console.error(`[Syncer] Validation failed after retry for ${awemeId}`)
                cleanupFailedDownload(folderPath)
                return false
              }
            }

            // Image to JPG conversion
            if (
              (awemeData.awemeType || 0) === 68 &&
              getSetting('convert_images_to_jpg') === 'true'
            ) {
              await convertFolderImagesToJpg(join(userPath, awemeId))
            }

            const post = createPost({
              aweme_id: awemeId,
              user_id: user.id,
              sec_uid: user.sec_uid,
              nickname: awemeData.nickname || user.nickname,
              caption: awemeData.caption || '',
              // descRaw 为原始未转义文案；desc 会被 polydl 转义为下划线
              desc: awemeData.descRaw || awemeData.desc || '',
              aweme_type: awemeData.awemeType || 0,
              create_time: awemeData.createTime || '',
              folder_name: awemeId,
              video_path: folderPath,
              cover_path: folderPath,
              music_path: folderPath
            })
            emitPostDownloaded(post, folderPath, 'sync')

            return true
          } catch (error) {
            console.error(`[Syncer] Failed to download ${awemeId}:`, error)
            cleanupFailedDownload(join(userPath, awemeId))
            return false
          }
        })
      )

      const batchDownloaded = batchResults.filter(Boolean).length
      downloadedCount += batchDownloaded
      failedDownloads += batch.length - batchDownloaded

      sendProgress({
        userId,
        status: 'syncing',
        nickname: user.nickname,
        currentVideo: downloadedCount,
        totalVideos: totalToDownload,
        downloadedCount,
        skippedCount,
        fetchedCount,
        message: `已完成 ${downloadedCount}/${totalToDownload}`
      })

      if (i + batchSize < videosToDownload.length && !syncState?.abort) {
        sendProgress({
          userId,
          status: 'syncing',
          nickname: user.nickname,
          currentVideo: downloadedCount,
          totalVideos: totalToDownload,
          downloadedCount,
          skippedCount,
          fetchedCount,
          message: `休息 ${batchDelayMs / 1000} 秒...`
        })
        await new Promise((resolve) => setTimeout(resolve, batchDelayMs))
      }
    }

    if (syncState?.abort) {
      scan.markIncomplete('cancelled')
      finishStatus = 'cancelled'
      updateUserSyncStatus(userId, 'idle', undefined, {
        fetched: fetchedCount,
        downloaded: downloadedCount,
        outcome: 'cancelled'
      })
      logUserSync({
        userId,
        nickname: user.nickname,
        trigger,
        level: 'warn',
        stage: 'sync-cancelled',
        message: '同步已取消',
        counts: { success: downloadedCount, skipped: skippedCount, fetched: fetchedCount }
      })
      sendProgress({
        userId,
        status: 'stopped',
        nickname: user.nickname,
        currentVideo: downloadedCount,
        totalVideos: totalToDownload,
        downloadedCount,
        skippedCount,
        fetchedCount,
        message: '同步已取消'
      })
    } else {
      if (failedDownloads > 0) {
        scan.markIncomplete('download-failed')
        throw new Error(`${failedDownloads} 个作品下载失败`)
      }
      // 全部待下载成功、无取消/截断/风控且已到边界或自然末尾时写盘
      scan.commit()
      finishStatus = 'completed'
      const now = Math.floor(Date.now() / 1000)
      updateUserSyncStatus(userId, 'idle', now, {
        fetched: fetchedCount,
        downloaded: downloadedCount,
        outcome: 'completed'
      })
      const skipMsg = skippedCount > 0 ? `，跳过 ${skippedCount} 个已下载` : ''
      logUserSync({
        userId,
        nickname: user.nickname,
        trigger,
        level: 'success',
        stage: 'sync-done',
        message:
          downloadedCount > 0
            ? `同步完成，新增 ${downloadedCount} 个${skipMsg}`
            : `同步完成，零新增${skipMsg}`,
        counts: {
          success: downloadedCount,
          skipped: skippedCount,
          fetched: fetchedCount,
          failed: failedDownloads > 0 ? failedDownloads : undefined
        }
      })
      sendProgress({
        userId,
        status: 'completed',
        nickname: user.nickname,
        currentVideo: downloadedCount,
        totalVideos: downloadedCount,
        downloadedCount,
        skippedCount,
        fetchedCount,
        message: `${user.nickname} 同步完成，新下载 ${downloadedCount} 个${skipMsg}`
      })
    }
  } catch (error) {
    finishStatus = 'failed'
    failureMessage = (error as Error).message
    console.error(`[Syncer] Error syncing user ${user.nickname}:`, error)
    updateUserSyncStatus(userId, 'error', undefined, {
      fetched: fetchedCount,
      downloaded: downloadedCount,
      outcome: 'failed'
    })
    logUserSync({
      userId,
      nickname: user.nickname,
      trigger,
      level: 'error',
      stage: 'sync-failed',
      message: `同步失败: ${failureMessage}`,
      counts: {
        success: downloadedCount,
        skipped: skippedCount,
        fetched: fetchedCount,
        failed: failedDownloads > 0 ? failedDownloads : undefined
      }
    })
    sendProgress({
      userId,
      status: 'failed',
      nickname: user.nickname,
      currentVideo: downloadedCount,
      totalVideos: 0,
      downloadedCount,
      skippedCount,
      fetchedCount,
      message: `同步失败: ${(error as Error).message}`
    })
  } finally {
    runningSyncs.delete(userId)
    // 与下载任务共用事件，便于统计看板对 videos 求和得到「总下载量」
    track('download_finished', {
      kind: 'sync',
      source,
      videos: downloadedCount,
      status: finishStatus
    })
  }
  return {
    status: finishStatus,
    downloaded: downloadedCount,
    skipped: skippedCount,
    error: failureMessage,
    unavailable: unavailableCount,
    unavailableItems
  }
}

async function syncPlatformUser(
  user: NonNullable<ReturnType<typeof getUserById>>,
  source: SyncSource,
  trigger: SyncTrigger,
  platform: 'bilibili' | 'kuaishou',
  fullSync: boolean
): Promise<SyncResult> {
  const { id: userId, nickname } = user
  const context = { userId, nickname, trigger }
  let downloaded = 0,
    skipped = 0,
    fetched = 0,
    locked = 0,
    unavailable = 0
  let unavailableItems: UnavailableWork[] = []
  let status: SyncResult['status'] = 'failed'
  let error: string | undefined
  let notice = ''
  runningSyncs.set(userId, { abort: false })
  try {
    updateUserSyncStatus(userId, 'syncing')
    logUserSync({ ...context, stage: 'sync-start', level: 'info', message: '开始同步' })
    const globalMax = Math.max(0, parseInt(getSetting('max_download_count') || '0') || 0)
    const hooks = {
      limit: user.max_download_count > 0 ? user.max_download_count : globalMax,
      concurrency: platform === 'bilibili' ? readBilibiliConcurrency() : readKuaishouConcurrency(),
      isAborted: () => runningSyncs.get(userId)?.abort === true,
      source: 'sync' as const,
      fullSync,
      scope: 'sync',
      onProgress: (event: {
        current: number
        total: number
        downloaded: number
        skipped: number
        fetched?: number
        message: string
      }) => {
        downloaded = event.downloaded
        skipped = event.skipped
        fetched = event.fetched ?? fetched
        sendProgress({
          userId,
          nickname,
          status: 'syncing',
          currentVideo: event.current,
          totalVideos: event.total,
          downloadedCount: downloaded,
          skippedCount: skipped,
          fetchedCount: fetched,
          message: event.message
        })
      }
    }
    const result =
      platform === 'bilibili'
        ? await downloadBilibiliCreator(user, hooks)
        : await downloadKuaishouCreator(user, hooks)
    downloaded = result.downloaded
    skipped = result.skipped
    if ('locked' in result) locked = Number(result.locked)
    if ('unavailable' in result) unavailable = Number(result.unavailable)
    if ('unavailableItems' in result) unavailableItems = result.unavailableItems
    if ('notice' in result && result.notice) notice = String(result.notice)
    status = result.aborted ? 'cancelled' : 'completed'
    const failed = fetched - skipped - downloaded - locked - unavailable
    if (unavailable > 0) {
      const detail = unavailableItems
        .slice(0, 10)
        .map((item) => `${item.id}（${item.reason}）`)
        .join('、')
      logUserSync({
        ...context,
        level: 'warn',
        stage: 'sync-unavailable',
        message: `发现 ${unavailable} 个作品永久失效，已记录并跳过：${detail}${unavailableItems.length > 10 ? ' 等' : ''}`,
        counts: { fetched, failed: unavailable }
      })
    }
    if (!result.aborted && (failed > 0 || notice))
      throw new Error(notice || `${failed} 个作品下载失败`)
  } catch (cause) {
    status = 'failed'
    error = cause instanceof Error ? cause.message : String(cause)
  } finally {
    runningSyncs.delete(userId)
    track('download_finished', { kind: 'sync', source, videos: downloaded, status })
  }
  const ok = status === 'completed'
  const cancelled = status === 'cancelled'
  updateUserSyncStatus(
    userId,
    status === 'failed' ? 'error' : 'idle',
    ok ? Math.floor(Date.now() / 1000) : undefined,
    { fetched, downloaded, outcome: status }
  )
  const message = ok
    ? `${nickname} 同步完成，新下载 ${downloaded} 个，跳过 ${skipped} 个${lockedNote(locked)}`
    : cancelled
      ? '同步已取消'
      : `同步失败: ${error}`
  logUserSync({
    ...context,
    level: ok ? 'success' : cancelled ? 'warn' : 'error',
    stage: ok ? 'sync-done' : `sync-${status}`,
    message,
    counts: {
      fetched,
      success: downloaded,
      skipped: skipped + locked,
      failed: unavailable > 0 ? unavailable : undefined
    }
  })
  sendProgress({
    userId,
    nickname,
    status: cancelled ? 'stopped' : ok ? 'completed' : 'failed',
    currentVideo: downloaded,
    totalVideos: fetched - skipped,
    downloadedCount: downloaded,
    skippedCount: skipped,
    fetchedCount: fetched,
    message
  })
  return { status, downloaded, skipped, error, unavailable, unavailableItems }
}

/** polydl 明确暴露的不可用标记才判永久失效，不看错误文案。 */
function douyinUnavailableReason(data: {
  isProhibited?: boolean | number | string
}): string | null {
  const prohibited = data.isProhibited
  if (prohibited === true || prohibited === 1 || prohibited === '1') {
    return '作品被平台标记为禁止（isProhibited）'
  }
  // Unknown privacy values do not prove that an item was deleted.
  return null
}

export function stopUserSync(userId: number): void {
  const syncState = runningSyncs.get(userId)
  if (syncState) {
    syncState.abort = true
  }
}

export function isUserSyncing(userId: number): boolean {
  return runningSyncs.has(userId)
}

export function getAnyUserSyncing(): number | null {
  const entries = Array.from(runningSyncs.entries())
  return entries.length > 0 ? entries[0][0] : null
}

export function getAllSyncingUserIds(): number[] {
  return Array.from(runningSyncs.keys())
}
