import { BrowserWindow } from 'electron'
import { join } from 'path'
import { existsSync, readdirSync, unlinkSync } from 'fs'
import { execFile } from 'child_process'
import { promisify } from 'util'
import { ffmpegPath } from '../../utils/ffmpeg-path'

const execFileAsync = promisify(execFile)
import { DouyinDownloader } from 'polydl'
import {
  getTaskById,
  updateTask,
  getSetting,
  createPost,
  getPostByAwemeId,
  type DbTaskWithUsers,
  type DbUser
} from '../../database'
import { validateDownloadFolder, cleanupFailedDownload, expectsMusic } from './validator'
import { emitPostDownloaded } from '../scripts/emit'
import { track } from '../telemetry'
import { getDownloadPath } from '../media'
import { diagnoseUserPost } from '../douyin/client'
import { withOriginalVideo } from '../douyin/jingxuan'
import { fetchUserPostPages } from '../douyin/user-post'
import { downloadFromPool, lookupPool, sharePostList } from '../pool/share'
import { runWithConcurrency } from '../../utils/concurrency'
import { emitPanelProgress } from '../panel/progress'
import { isBackfillLimitMode } from './limit-mode'
import { createIncrementalScan } from './incremental'
import { emitSyncLog, type SyncLogSource } from '../sync-log'
import { normalizeCreatorPlatform } from '../../../shared/platforms'
import { bilibiliCookie } from '../bilibili/client'
import { downloadBilibiliCreator } from '../bilibili/download'
import { downloadKuaishouCreator } from '../kuaishou/download'

/** 下载任务触发来源：手动点开始 / 定时调度 */
export type DownloadSource = 'manual' | 'schedule'

/** 一次任务下载的最终结果。失败不抛出而是收敛在这里，调用方据此记录日志 / 更新时间 */
export interface DownloadTaskResult {
  status: 'completed' | 'cancelled' | 'failed'
  downloaded: number
  error?: string
}

// 全局串行队列：避免多个分享链接同时下载打爆抖音 CDN 导致 mp3 被限流丢失。
// 单作品下载逐个排队执行，互不抢占连接。
let singlePostQueue: Promise<unknown> = Promise.resolve()
function enqueueSinglePost<T>(work: () => Promise<T>): Promise<T> {
  const run = singlePostQueue.then(work, work)
  singlePostQueue = run.catch(() => {})
  return run
}

export interface DownloadProgress {
  taskId: number
  status: 'running' | 'completed' | 'failed'
  currentUser: string | null
  currentUserIndex: number
  totalUsers: number
  currentVideo: number
  totalVideos: number
  message: string
  downloadedPosts: number
}

/** 单个用户本轮的真实计数：成功 / 跳过（已下载、只能试看）/ 失败 */
interface UserDownloadOutcome {
  downloaded: number
  skipped: number
  failed: number
}

const runningTasks: Map<number, { abort: boolean }> = new Map()

function sendProgress(progress: DownloadProgress): void {
  const windows = BrowserWindow.getAllWindows()
  for (const win of windows) {
    win.webContents.send('download:progress', progress)
  }
  // 管理端节点把同一份进度转发出去；这里失败不能影响下载本身
  try {
    emitPanelProgress('download', progress)
  } catch (error) {
    console.error('[Downloader] 转发进度失败:', error)
  }
}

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

function formatFolderName(awemeId: string): string {
  return awemeId
}

/** polydl 明确暴露的不可用标记才判永久失效，不看错误文案（与 syncer.ts 保持一致） */
function douyinUnavailableReason(data: {
  isProhibited?: boolean | number | string
}): string | null {
  const prohibited = data.isProhibited
  if (prohibited === true || prohibited === 1 || prohibited === '1') {
    return '作品被平台标记为禁止（isProhibited）'
  }
  return null
}

export async function startDownloadTask(
  taskId: number,
  options: { source?: DownloadSource; fullSync?: boolean } = {}
): Promise<DownloadTaskResult> {
  const source: DownloadSource = options.source ?? 'manual'
  // 手动强制全量：true 时绕过增量提前结束；默认（缺省/false）增量
  const fullSync = options.fullSync === true
  const logSource: SyncLogSource = source === 'schedule' ? 'schedule' : 'manual'
  // 前置校验失败也要留下持久化反馈；日志写入失败不影响主流程
  const logPrecheckFailure = (
    taskName: string | undefined,
    level: 'warn' | 'error',
    stage: string,
    message: string
  ): void => {
    try {
      emitSyncLog({
        scope: 'task',
        level,
        stage,
        source: logSource,
        taskId,
        taskName,
        message
      })
    } catch (error) {
      console.error('[SyncLog] 记录前置校验失败日志出错:', (error as Error).message)
    }
  }
  const task = getTaskById(taskId)
  if (!task) {
    logPrecheckFailure(
      undefined,
      'error',
      'task-precheck-failed',
      `任务 #${taskId} 不存在（可能已被删除）`
    )
    throw new Error('任务不存在')
  }

  if (runningTasks.has(taskId)) {
    logPrecheckFailure(
      task.name,
      'warn',
      'task-skipped',
      `任务正在执行中，忽略重复执行（来源：${logSource}）`
    )
    throw new Error('任务正在执行中')
  }

  const cookie = getSetting('douyin_cookie') || ''
  const needsDouyin =
    task.users.length === 0 ||
    task.users.some((user) => normalizeCreatorPlatform(user.platform) === 'douyin')
  const needsBilibili = task.users.some(
    (user) => normalizeCreatorPlatform(user.platform) === 'bilibili'
  )
  if (needsDouyin && !cookie) {
    logPrecheckFailure(
      task.name,
      'error',
      'task-precheck-failed',
      '任务无法开始：请先配置抖音 Cookie'
    )
    throw new Error('请先配置抖音 Cookie')
  }
  if (needsBilibili && !bilibiliCookie()) {
    logPrecheckFailure(
      task.name,
      'error',
      'task-precheck-failed',
      '任务无法开始：请先配置哔哩哔哩 Cookie'
    )
    throw new Error('请先配置哔哩哔哩 Cookie')
  }

  const globalMaxDownloadCount = Math.max(0, parseInt(getSetting('max_download_count') || '0') || 0)
  // 负数 / 0 会让分批循环 i += batchSize 永不前进
  const videoDownloadConcurrency = Math.max(
    1,
    parseInt(getSetting('video_download_concurrency') || '3') || 3
  )

  const concurrency = Math.max(1, task.concurrency || 3)

  // 先占位再进入 try：updateTask / 日志写入 / 下载任一环节抛错都由 finally 释放，避免任务被锁死
  runningTasks.set(taskId, { abort: false })

  // 计算历史已下载数量（从用户的 downloaded_count 动态统计）
  const historicalDownloads = task.users.reduce((sum, u) => sum + (u.downloaded_count || 0), 0)
  let totalDownloaded = 0
  let totalSkipped = 0
  let totalFailedVideos = 0
  // completed | cancelled | failed — 任务真正跑过之后上报一次
  let finishStatus: 'completed' | 'cancelled' | 'failed' = 'failed'
  let failureMessage: string | undefined

  try {
    updateTask(taskId, { status: 'running' })
    emitSyncLog({
      scope: 'task',
      level: 'info',
      stage: 'task-start',
      source: logSource,
      taskId,
      taskName: task.name,
      message: `开始执行任务「${task.name}」：${task.users.length} 个用户`,
      counts: { total: task.users.length }
    })
    const downloadPath = getDownloadPath()
    sendProgress({
      taskId,
      status: 'running',
      currentUser: null,
      currentUserIndex: 0,
      totalUsers: task.users.length,
      currentVideo: 0,
      totalVideos: 0,
      message: '正在初始化下载...',
      downloadedPosts: historicalDownloads
    })

    // 使用并发控制下载用户视频
    const userTasks = task.users.map((user, index) => () => {
      // 优先使用用户级别的下载限制，如果为0则使用全局设置
      const userMaxCount = (user as DbUser & { max_download_count?: number }).max_download_count
      const maxDownloadCount =
        userMaxCount && userMaxCount > 0 ? userMaxCount : globalMaxDownloadCount
      return downloadUserVideos(
        taskId,
        task,
        user,
        index,
        downloadPath,
        cookie,
        maxDownloadCount,
        historicalDownloads,
        videoDownloadConcurrency,
        logSource,
        fullSync
      )
    })

    const results = await runWithConcurrency(userTasks, concurrency)
    // 单个用户失败不中断其他用户；累计成功数量，同时记下失败的用户
    const failedUsers: { nickname: string; message: string }[] = []
    for (const [index, result] of results.entries()) {
      if (result instanceof Error) {
        const nickname = task.users[index]?.nickname ?? String(index)
        console.error(`[Downloader] 用户 ${nickname} 下载失败:`, result.message)
        failedUsers.push({ nickname, message: result.message })
        continue
      }
      totalDownloaded += result.downloaded
      totalSkipped += result.skipped
      totalFailedVideos += result.failed
    }

    // 检查是否被中止
    const taskState = runningTasks.get(taskId)
    const allFailed = task.users.length > 0 && failedUsers.length === task.users.length
    if (allFailed && !taskState?.abort) {
      // 每个用户都失败（典型是 Cookie 过期 / 被风控）不能记成「完成」，否则用户永远不知道
      throw new Error(
        `全部 ${failedUsers.length} 个用户下载失败，首个错误：${failedUsers[0].message}`
      )
    }
    if (taskState?.abort) {
      finishStatus = 'cancelled'
      updateTask(taskId, { status: 'failed', downloaded_videos: totalDownloaded })
      sendProgress({
        taskId,
        status: 'failed',
        currentUser: null,
        currentUserIndex: task.users.length,
        totalUsers: task.users.length,
        currentVideo: 0,
        totalVideos: 0,
        message: '任务已取消',
        downloadedPosts: historicalDownloads + totalDownloaded
      })
      emitSyncLog({
        scope: 'task',
        level: 'warn',
        stage: 'task-cancelled',
        source: logSource,
        taskId,
        taskName: task.name,
        message: `任务已取消：成功 ${totalDownloaded} 个，失败 ${totalFailedVideos} 个，跳过 ${totalSkipped} 个`,
        counts: { success: totalDownloaded, failed: totalFailedVideos, skipped: totalSkipped }
      })
    } else {
      finishStatus = 'completed'
      if (failedUsers.length > 0) {
        failureMessage = `${failedUsers.length} 个用户下载失败：${failedUsers
          .map((item) => `${item.nickname}（${item.message}）`)
          .join('；')}`
      }
      updateTask(taskId, { status: 'completed', downloaded_videos: totalDownloaded })
      sendProgress({
        taskId,
        status: 'completed',
        currentUser: null,
        currentUserIndex: task.users.length,
        totalUsers: task.users.length,
        currentVideo: 0,
        totalVideos: 0,
        message:
          failedUsers.length > 0
            ? `下载完成，共 ${totalDownloaded} 个作品，${failedUsers.length} 个用户失败`
            : `下载完成，共 ${totalDownloaded} 个作品`,
        downloadedPosts: historicalDownloads + totalDownloaded
      })
      const failedSummary =
        failedUsers.length > 0
          ? `，${failedUsers.length} 个用户失败（${failedUsers.map((item) => item.nickname).join('、')}）`
          : ''
      emitSyncLog({
        scope: 'task',
        level: failedUsers.length > 0 || totalFailedVideos > 0 ? 'warn' : 'success',
        stage: 'task-done',
        source: logSource,
        taskId,
        taskName: task.name,
        message: `任务完成：成功 ${totalDownloaded} 个，失败 ${totalFailedVideos} 个，跳过 ${totalSkipped} 个${failedSummary}`,
        counts: { success: totalDownloaded, failed: totalFailedVideos, skipped: totalSkipped }
      })
    }
  } catch (error) {
    finishStatus = 'failed'
    failureMessage = (error as Error).message
    console.error('[Downloader] Task failed:', error)
    updateTask(taskId, { status: 'failed', downloaded_videos: totalDownloaded })
    sendProgress({
      taskId,
      status: 'failed',
      currentUser: null,
      currentUserIndex: 0,
      totalUsers: task.users.length,
      currentVideo: 0,
      totalVideos: 0,
      message: `下载失败: ${(error as Error).message}`,
      downloadedPosts: historicalDownloads + totalDownloaded
    })
    emitSyncLog({
      scope: 'task',
      level: 'error',
      stage: 'task-failed',
      source: logSource,
      taskId,
      taskName: task.name,
      message: `任务失败: ${(error as Error).message}`,
      counts: { success: totalDownloaded, failed: totalFailedVideos, skipped: totalSkipped }
    })
  } finally {
    runningTasks.delete(taskId)
    // 匿名统计：一次任务结束 = 1 次运行；videos 为本轮实际新下数量
    track('download_finished', {
      kind: 'task',
      source,
      videos: totalDownloaded,
      status: finishStatus
    })
  }
  return { status: finishStatus, downloaded: totalDownloaded, error: failureMessage }
}

async function downloadUserVideos(
  taskId: number,
  task: DbTaskWithUsers,
  user: DbUser,
  userIndex: number,
  basePath: string,
  cookie: string,
  maxDownloadCount: number,
  historicalDownloads: number,
  videoConcurrency: number,
  source: SyncLogSource,
  fullSync: boolean
): Promise<UserDownloadOutcome> {
  const taskState = runningTasks.get(taskId)
  if (taskState?.abort) return { downloaded: 0, skipped: 0, failed: 0 }

  const logUser = (
    level: 'info' | 'success' | 'warn' | 'error',
    stage: string,
    message: string,
    counts?: UserDownloadOutcome
  ): void => {
    emitSyncLog({
      scope: 'task',
      level,
      stage,
      source,
      taskId,
      taskName: task.name,
      userId: user.id,
      userNickname: user.nickname,
      message,
      counts: counts
        ? { success: counts.downloaded, failed: counts.failed, skipped: counts.skipped }
        : undefined
    })
  }
  const userOrder = `第 ${userIndex + 1}/${task.users.length} 个用户`
  logUser('info', 'task-user-start', `开始处理用户 ${user.nickname}（${userOrder}）`)

  if (normalizeCreatorPlatform(user.platform) === 'kuaishou') {
    let lastProgress = { current: 0, total: 0, downloaded: 0, skipped: 0 }
    const outcome = await downloadKuaishouCreator(user, {
      limit: maxDownloadCount,
      concurrency: videoConcurrency,
      isAborted: () => runningTasks.get(taskId)?.abort === true,
      source: 'task',
      fullSync,
      scope: `task:${taskId}`,
      onProgress: (event) => {
        lastProgress = event
        sendProgress({
          taskId,
          status: 'running',
          currentUser: user.nickname,
          currentUserIndex: userIndex + 1,
          totalUsers: task.users.length,
          currentVideo: event.current,
          totalVideos: event.total,
          message: event.message,
          downloadedPosts: historicalDownloads + event.downloaded
        })
      }
    })
    const failed = outcome.aborted ? 0 : Math.max(0, lastProgress.total - outcome.downloaded)
    const counts: UserDownloadOutcome = {
      downloaded: outcome.downloaded,
      skipped: outcome.skipped,
      failed
    }
    const notice = outcome.notice ? `，${outcome.notice}` : ''
    logUser(
      outcome.aborted ? 'warn' : failed > 0 ? 'warn' : 'success',
      outcome.aborted ? 'task-user-cancelled' : 'task-user-done',
      `用户 ${user.nickname} ${outcome.aborted ? '已取消' : '完成'}：成功 ${outcome.downloaded} 个，失败 ${failed} 个，跳过 ${outcome.skipped} 个${notice}`,
      counts
    )
    return counts
  }

  if (normalizeCreatorPlatform(user.platform) === 'bilibili') {
    let lastProgress = { current: 0, total: 0, downloaded: 0, skipped: 0 }
    const outcome = await downloadBilibiliCreator(user, {
      limit: maxDownloadCount,
      concurrency: videoConcurrency,
      isAborted: () => runningTasks.get(taskId)?.abort === true,
      source: 'task',
      fullSync,
      scope: `task:${taskId}`,
      onProgress: (event) => {
        lastProgress = event
        sendProgress({
          taskId,
          status: 'running',
          currentUser: user.nickname,
          currentUserIndex: userIndex + 1,
          totalUsers: task.users.length,
          currentVideo: event.current,
          totalVideos: event.total,
          message: event.message,
          downloadedPosts: historicalDownloads + event.downloaded
        })
      }
    })
    // 锁定（充电专属/付费试看）与平台确证永久不可用稿件不算下载失败
    const unavailable = outcome.unavailable ?? 0
    const unavailableItems = outcome.unavailableItems ?? []
    const failed = outcome.aborted
      ? 0
      : Math.max(0, lastProgress.total - outcome.downloaded - outcome.locked - unavailable)
    const counts: UserDownloadOutcome = {
      downloaded: outcome.downloaded,
      skipped: outcome.skipped + outcome.locked,
      failed
    }
    if (unavailable > 0) {
      const detail = unavailableItems
        .slice(0, 10)
        .map((item) => `${item.id}（${item.reason}）`)
        .join('、')
      logUser(
        'warn',
        'task-user-unavailable',
        `用户 ${user.nickname} 发现 ${unavailable} 个作品永久失效，已记录并跳过：${detail}${unavailableItems.length > 10 ? ' 等' : ''}`
      )
    }
    const unavailableNote = unavailable > 0 ? `，永久失效 ${unavailable} 个` : ''
    logUser(
      outcome.aborted || failed > 0 || unavailable > 0 ? 'warn' : 'success',
      outcome.aborted ? 'task-user-cancelled' : 'task-user-done',
      `用户 ${user.nickname} ${outcome.aborted ? '已取消' : '完成'}：成功 ${outcome.downloaded} 个，失败 ${failed} 个，跳过 ${outcome.skipped + outcome.locked} 个${unavailableNote}`,
      counts
    )
    return counts
  }

  const userPath = join(basePath, user.sec_uid)
  let downloadedCount = 0
  let skippedCount = 0
  let failedCount = 0

  sendProgress({
    taskId,
    status: 'running',
    currentUser: user.nickname,
    currentUserIndex: userIndex + 1,
    totalUsers: task.users.length,
    currentVideo: 0,
    totalVideos: 0,
    message: `正在获取 ${user.nickname} 的作品列表...`,
    downloadedPosts: historicalDownloads + downloadedCount
  })

  try {
    const downloader = new DouyinDownloader({
      cookie,
      downloadPath: userPath,
      naming: '{aweme_id}',
      folderize: true,
      cover: true,
      music: true,
      desc: true
    })

    // maxCounts：「只看最新 N 个」时限制翻页数量；补齐模式或不限数量时为 0
    const maxCounts = maxDownloadCount > 0 && !isBackfillLimitMode() ? maxDownloadCount : 0
    const scan = createIncrementalScan({
      platform: 'douyin',
      secUid: user.sec_uid,
      fullSync,
      scope: `task:${taskId}`
    })
    // 共享池“完整列表”标记：只有真正翻到平台末页且未受下载上限限制时才为 true
    let platformEndOfList = false

    // 收集待下载的视频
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
    const unavailableItems: { id: string; reason: string }[] = []
    // 共享计划：翻到的作品列表整体上传到共享池
    const listed: Parameters<typeof sharePostList>[1] = []

    // 直连优先，被 Argus 拦（403「Uifid Not Found」）时自动补 uifid 或改走页面上下文
    for await (const postFilter of fetchUserPostPages(user.sec_uid, { maxCounts })) {
      if (taskState?.abort) {
        scan.markIncomplete('cancelled')
        break
      }
      // 风控时抖音有两种返回，polydl 都不会抛错，不检查就会被当成「无新作品」并更新 last_sync_at：
      // - HTTP 403 + 非 JSON 响应体：解析不出 status_code，statusCode 为 null
      // - status_code≠0 且 aweme_list 为空的合法 JSON
      if (postFilter.statusCode === null) {
        const detail = await diagnoseUserPost(user.sec_uid)
        scan.markIncomplete('risk')
        throw new Error(
          `抖音接口没有返回有效 JSON（${detail}），多半是被风控拦截，请重新登录后重试`
        )
      }
      if (postFilter.statusCode !== 0) {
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
        if (taskState?.abort) {
          pageTruncated = true
          break
        }
        const awemeData = awemeList[i]
        const awemeId = awemeData.awemeId
        // 增量扫描：排除本地已有和去重之前，按平台返回顺序上报每个实际取回的作品
        if (awemeId) scan.visit(awemeId, pinnedFlags[i] === true)
        if (!awemeId) continue

        // 检查是否已下载
        const existing = getPostByAwemeId(awemeId)
        if (existing) {
          skippedCount++
          if (skippedCount % 20 === 0) {
            sendProgress({
              taskId,
              status: 'running',
              currentUser: user.nickname,
              currentUserIndex: userIndex + 1,
              totalUsers: task.users.length,
              currentVideo: downloadedCount,
              totalVideos: maxDownloadCount || user.aweme_count,
              message: `已跳过 ${skippedCount} 个已下载作品...`,
              downloadedPosts: historicalDownloads + downloadedCount
            })
          }
          continue
        }

        // 只认 polydl 暴露的结构化永久状态；CDN 404/超时/校验失败仍按失败阻断锚点
        const unavailableReason = douyinUnavailableReason(awemeData)
        if (unavailableReason) {
          unavailableItems.push({ id: awemeId, reason: unavailableReason })
          console.warn(
            `[Downloader] 作品已永久不可用，记录警告并跳过 ${awemeId}：${unavailableReason}`
          )
          continue
        }

        videosToDownload.push({ awemeId, awemeData })

        // 检查是否达到最大数量
        if (maxDownloadCount > 0 && videosToDownload.length >= maxDownloadCount) {
          // 本页还有未取回的作品才算页中截断；恰好到页尾仍是完整一页
          if (i < awemeList.length - 1) pageTruncated = true
          hitLimit = true
          break
        }
      }

      if (taskState?.abort) {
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

      if (pageTruncated) break
      if (hitLimit) break
      if (stopPaging) break
    }

    // 共享池“完整列表”只在平台真实末页且无下载上限时为 true；增量提前停止、限额截断、取消都不算完整
    if (!taskState?.abort) {
      sharePostList(user.sec_uid, listed, platformEndOfList && maxDownloadCount === 0)
    }

    if (unavailableItems.length > 0) {
      const detail = unavailableItems
        .slice(0, 10)
        .map((item) => `${item.id}（${item.reason}）`)
        .join('、')
      logUser(
        'warn',
        'task-user-unavailable',
        `用户 ${user.nickname} 发现 ${unavailableItems.length} 个作品永久失效，已记录并跳过：${detail}${unavailableItems.length > 10 ? ' 等' : ''}`
      )
    }

    if (videosToDownload.length === 0) {
      // 仅当无失败/取消/截断且已到自然末尾或历史边界时才会写盘，其余由 scan 内部拒绝
      if (!taskState?.abort) scan.commit()
      sendProgress({
        taskId,
        status: 'running',
        currentUser: user.nickname,
        currentUserIndex: userIndex + 1,
        totalUsers: task.users.length,
        currentVideo: 0,
        totalVideos: 0,
        message: `${user.nickname} 无新作品需要下载，跳过 ${skippedCount} 个已下载`,
        downloadedPosts: historicalDownloads
      })
      const unavailableNote =
        unavailableItems.length > 0 ? `，永久失效 ${unavailableItems.length} 个` : ''
      logUser(
        unavailableItems.length > 0 ? 'warn' : 'info',
        'task-user-done',
        `用户 ${user.nickname} 无新作品，跳过 ${skippedCount} 个已下载${unavailableNote}`,
        { downloaded: 0, skipped: skippedCount, failed: 0 }
      )
      return { downloaded: 0, skipped: skippedCount, failed: 0 }
    }

    // 并发下载视频
    // 批次并发下载，每批完成后休息
    // 共享计划：先一次查出哪些作品池里有，只对这些走共享池
    const inPool = await lookupPool(videosToDownload.map((v) => v.awemeId))
    const totalToDownload = videosToDownload.length
    const batchSize = videoConcurrency
    const batchDelayMs = 3000 // 每批完成后休息3秒

    sendProgress({
      taskId,
      status: 'running',
      currentUser: user.nickname,
      currentUserIndex: userIndex + 1,
      totalUsers: task.users.length,
      currentVideo: 0,
      totalVideos: totalToDownload,
      message: `开始下载 ${totalToDownload} 个视频 (每批 ${batchSize} 个)...`,
      downloadedPosts: historicalDownloads
    })
    logUser(
      'info',
      'task-download',
      `用户 ${user.nickname} 开始下载 ${totalToDownload} 个视频（每批 ${batchSize} 个）`
    )

    // 分批下载
    for (let i = 0; i < videosToDownload.length; i += batchSize) {
      if (taskState?.abort) break

      const batch = videosToDownload.slice(i, i + batchSize)
      const batchNum = Math.floor(i / batchSize) + 1
      const totalBatches = Math.ceil(videosToDownload.length / batchSize)

      sendProgress({
        taskId,
        status: 'running',
        currentUser: user.nickname,
        currentUserIndex: userIndex + 1,
        totalUsers: task.users.length,
        currentVideo: downloadedCount,
        totalVideos: totalToDownload,
        message: `正在下载第 ${batchNum}/${totalBatches} 批 (${batch.length} 个)...`,
        downloadedPosts: historicalDownloads + downloadedCount
      })

      // 并发下载当前批次
      const batchResults = await Promise.all(
        batch.map(async ({ awemeId, awemeData }) => {
          if (taskState?.abort) return false

          const folderName = formatFolderName(awemeId)

          try {
            const expectMusic = expectsMusic(awemeData)

            const folderPath = join(userPath, folderName)

            // 共享池里有就从池里下；否则开启精选接口时先下原画。校验失败后的重试用原数据，即回退
            if (!(inPool.has(awemeId) && (await downloadFromPool(awemeId, folderPath)))) {
              await downloader.createDownloadTasks(await withOriginalVideo(awemeData), userPath)
            }

            // Validate download
            if (!validateDownloadFolder(folderPath, awemeData.awemeType || 0, expectMusic)) {
              // Cleanup and retry once
              cleanupFailedDownload(folderPath)
              await downloader.createDownloadTasks(awemeData, userPath)

              if (!validateDownloadFolder(folderPath, awemeData.awemeType || 0, expectMusic)) {
                console.error(`[Downloader] Validation failed after retry for ${awemeId}`)
                cleanupFailedDownload(folderPath)
                return false
              }
            }

            // Image to JPG conversion
            if (
              (awemeData.awemeType || 0) === 68 &&
              getSetting('convert_images_to_jpg') === 'true'
            ) {
              await convertFolderImagesToJpg(folderPath)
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
              folder_name: folderName,
              video_path: join(userPath, folderName),
              cover_path: join(userPath, folderName),
              music_path: join(userPath, folderName)
            })
            emitPostDownloaded(post, folderPath, 'task')

            return true
          } catch (error) {
            console.error(`[Downloader] Failed to download ${awemeId}:`, error)
            cleanupFailedDownload(join(userPath, folderName))
            return false
          }
        })
      )

      // 统计成功数量
      downloadedCount += batchResults.filter(Boolean).length
      if (!taskState?.abort) {
        failedCount += batchResults.filter((item) => !item).length
      }

      sendProgress({
        taskId,
        status: 'running',
        currentUser: user.nickname,
        currentUserIndex: userIndex + 1,
        totalUsers: task.users.length,
        currentVideo: downloadedCount,
        totalVideos: totalToDownload,
        message: `已完成 ${downloadedCount}/${totalToDownload}`,
        downloadedPosts: historicalDownloads + downloadedCount
      })
      logUser(
        'info',
        'task-download',
        `用户 ${user.nickname} 已完成 ${downloadedCount}/${totalToDownload}（成功 ${downloadedCount}，失败 ${failedCount}）`,
        { downloaded: downloadedCount, skipped: skippedCount, failed: failedCount }
      )

      // 如果还有下一批，休息一下
      if (i + batchSize < videosToDownload.length && !taskState?.abort) {
        sendProgress({
          taskId,
          status: 'running',
          currentUser: user.nickname,
          currentUserIndex: userIndex + 1,
          totalUsers: task.users.length,
          currentVideo: downloadedCount,
          totalVideos: totalToDownload,
          message: `休息 ${batchDelayMs / 1000} 秒...`,
          downloadedPosts: historicalDownloads + downloadedCount
        })
        await new Promise((resolve) => setTimeout(resolve, batchDelayMs))
      }
    }

    if (taskState?.abort) {
      scan.markIncomplete('cancelled')
    } else if (failedCount > 0) {
      scan.markIncomplete('download-failed')
    } else {
      // 全部待下载成功、无取消/截断/风控且已到边界或自然末尾时写盘
      scan.commit()
    }

    const skipMsg = skippedCount > 0 ? `，跳过 ${skippedCount} 个已下载` : ''
    sendProgress({
      taskId,
      status: 'running',
      currentUser: user.nickname,
      currentUserIndex: userIndex + 1,
      totalUsers: task.users.length,
      currentVideo: downloadedCount,
      totalVideos: downloadedCount,
      message: `${user.nickname} 完成，新下载 ${downloadedCount} 个${skipMsg}`,
      downloadedPosts: historicalDownloads + downloadedCount
    })
    logUser(
      failedCount > 0 ? 'warn' : 'success',
      'task-user-done',
      `用户 ${user.nickname} 完成：成功 ${downloadedCount} 个，失败 ${failedCount} 个，跳过 ${skippedCount} 个`,
      { downloaded: downloadedCount, skipped: skippedCount, failed: failedCount }
    )
  } catch (error) {
    console.error(`[Downloader] Error downloading user ${user.nickname}:`, error)
    sendProgress({
      taskId,
      status: 'running',
      currentUser: user.nickname,
      currentUserIndex: userIndex + 1,
      totalUsers: task.users.length,
      currentVideo: downloadedCount,
      totalVideos: 0,
      message: `${user.nickname} 下载出错: ${(error as Error).message}`,
      downloadedPosts: historicalDownloads + downloadedCount
    })
    logUser(
      'error',
      'task-user-failed',
      `用户 ${user.nickname} 下载出错: ${(error as Error).message}`,
      { downloaded: downloadedCount, skipped: skippedCount, failed: failedCount }
    )
    // 抛给并发池，让任务层知道这个用户失败了；池不会因此中断其他用户
    throw error
  }

  return { downloaded: downloadedCount, skipped: skippedCount, failed: failedCount }
}

export function stopDownloadTask(taskId: number): void {
  const taskState = runningTasks.get(taskId)
  if (taskState) {
    taskState.abort = true
  }
}

export function isTaskRunning(taskId: number): boolean {
  return runningTasks.has(taskId)
}

export type SinglePostResult =
  | { status: 'success'; folderPath: string }
  | { status: 'already-downloaded' }
  | { status: 'failed'; error: string }

interface SinglePostAwemeData {
  awemeId?: string
  awemeType?: number
  nickname?: string
  caption?: string
  desc?: string
  descRaw?: string
  createTime?: string
  musicStatus?: number
  musicPlayUrl?: string
  [key: string]: unknown
}

// 公开入口：经全局串行队列排队，避免并发分享链接下载相互限流导致 mp3 丢失。
export function downloadSinglePost(
  user: DbUser,
  awemeData: SinglePostAwemeData
): Promise<SinglePostResult> {
  return enqueueSinglePost(() => downloadSinglePostInner(user, awemeData))
}

async function downloadSinglePostInner(
  user: DbUser,
  awemeData: SinglePostAwemeData
): Promise<SinglePostResult> {
  const awemeId = awemeData.awemeId
  if (!awemeId) {
    return { status: 'failed', error: '作品数据缺少 aweme_id' }
  }

  if (getPostByAwemeId(awemeId)) {
    return { status: 'already-downloaded' }
  }

  const cookie = getSetting('douyin_cookie') || ''
  const basePath = getDownloadPath()
  const userPath = join(basePath, user.sec_uid)
  const folderName = formatFolderName(awemeId)
  const folderPath = join(userPath, folderName)

  try {
    const downloader = new DouyinDownloader({
      cookie,
      downloadPath: userPath,
      naming: '{aweme_id}',
      folderize: true,
      cover: true,
      music: true,
      desc: true
    })

    const expectMusic = expectsMusic(awemeData)

    // 开启精选接口时先下原画；校验失败后的重试用原数据，即回退
    await downloader.createDownloadTasks(await withOriginalVideo(awemeData), userPath)

    if (!validateDownloadFolder(folderPath, awemeData.awemeType || 0, expectMusic)) {
      cleanupFailedDownload(folderPath)
      await downloader.createDownloadTasks(awemeData, userPath)
      if (!validateDownloadFolder(folderPath, awemeData.awemeType || 0, expectMusic)) {
        cleanupFailedDownload(folderPath)
        return { status: 'failed', error: '下载校验失败' }
      }
    }

    if ((awemeData.awemeType || 0) === 68 && getSetting('convert_images_to_jpg') === 'true') {
      await convertFolderImagesToJpg(folderPath)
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
      folder_name: folderName,
      video_path: folderPath,
      cover_path: folderPath,
      music_path: folderPath
    })
    emitPostDownloaded(post, folderPath, 'single')

    track('download_finished', {
      kind: 'single',
      source: 'manual',
      videos: 1,
      status: 'completed'
    })
    return { status: 'success', folderPath }
  } catch (error) {
    console.error(`[Downloader] downloadSinglePost failed for ${awemeId}:`, error)
    cleanupFailedDownload(folderPath)
    track('download_finished', {
      kind: 'single',
      source: 'manual',
      videos: 0,
      status: 'failed'
    })
    return { status: 'failed', error: (error as Error).message }
  }
}

export async function convertFolderImagesToJpg(folderPath: string): Promise<void> {
  if (!existsSync(folderPath)) return
  try {
    const files = readdirSync(folderPath)
    for (const file of files) {
      if (file.includes('_cover')) continue
      const ext = file.split('.').pop()?.toLowerCase()
      if (ext !== 'webp' && ext !== 'png') continue
      const filePath = join(folderPath, file)
      const newPath = filePath.replace(/\.(webp|png)$/i, '.jpg')
      try {
        await execFileAsync(ffmpegPath, ['-i', filePath, '-q:v', '1', '-y', newPath])
        unlinkSync(filePath)
      } catch (e) {
        console.error(`[Downloader] Failed to convert ${file}:`, e)
      }
    }
  } catch (error) {
    console.error('[Downloader] Image conversion failed:', error)
  }
}
