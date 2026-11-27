import { readdirSync, statSync } from 'fs'
import { join } from 'path'
import {
  claimNextUpload,
  enqueuePosts,
  markUploadFailed,
  recordPostSynced,
  requeueFailedForRetry,
  requeueInterruptedUploads,
  type QueuedPost
} from '../../database'
import { appEvents } from '../app-events'
import { resolvePostFolder } from '../media'
import { createObjectStore, deleteObject, listObjects } from './client'
import { loadStorageConfig, type StorageConfig } from './config'
import { parseObjectKey, planPostObjects, postKeyPrefix } from './keys'
import { startAutoPrune } from './prune'
import { syncPostObjects, type LocalObject, type SyncedObject } from './sync-post'

let active = 0

// 失败的作品每隔一段时间自动重排；领取次数到上限就不再自动重试（等用户手动「重试失败」）
const AUTO_RETRY_INTERVAL_MS = 30 * 60 * 1000
const AUTO_RETRY_MAX_ATTEMPTS = 6

/**
 * 正在上传的作品。上传途中作品被删除 / 重下时标记放弃：
 * 上传结束后不写记录，删除的情况还要把刚传上去的对象删掉，否则桶里会留下无主对象。
 */
interface UploadState {
  abandoned: 'delete' | 'forget' | null
}
const inflight = new Map<string, UploadState>()

/** 作品要被删除（delete）或重下（forget）时调用；它不在上传就什么也不做 */
export function abandonUpload(awemeId: string, mode: 'delete' | 'forget'): void {
  const state = inflight.get(awemeId)
  if (state && state.abandoned !== 'delete') state.abandoned = mode
}

/** 按配置的并发数从队列里领作品上传；开关关着就只排队不传 */
export function kickUploads(): void {
  const config = loadStorageConfig()
  if (!config?.enabled) return
  while (active < config.concurrency) {
    let job: QueuedPost | null
    try {
      job = claimNextUpload()
    } catch (error) {
      console.error('[Storage] 领取上传任务失败:', (error as Error).message)
      return
    }
    if (!job) return
    active++
    // 每个任务一份状态：重下后同一作品可能又被领一次，旧任务不能读到 / 删掉新任务的状态
    const state: UploadState = { abandoned: null }
    const awemeId = job.aweme_id
    inflight.set(awemeId, state)
    void uploadPost(config, job, state).finally(() => {
      if (inflight.get(awemeId) === state) inflight.delete(awemeId)
      active--
      kickUploads()
    })
  }
}

/** 本地目录里要上传的文件；只剩封面（已清理过）或目录不在时返回 null，改走桶里认领 */
function localObjectsOf(job: QueuedPost): LocalObject[] | null {
  const folder = resolvePostFolder(job.sec_uid, job.folder_name || job.aweme_id)
  if (!folder) return null
  const plan = planPostObjects(readdirSync(folder), job.sec_uid, job.aweme_id)
  if (!plan.some((o) => o.kind !== 'cover')) return null
  return plan.map(({ file, ...rest }) => {
    const path = join(folder, file)
    return { ...rest, path, size: statSync(path).size }
  })
}

/**
 * 本地已经没有原文件（早先迁移后清理过）：桶里有这条作品的对象就直接认领。
 * 不能拿只剩封面的本地目录去「上传」，那样会把视频 / 图片的记录覆盖掉。
 */
async function claimFromBucket(config: StorageConfig, job: QueuedPost): Promise<SyncedObject[]> {
  const found = await listObjects(config, postKeyPrefix(job.sec_uid, job.aweme_id))
  const claimed = found.flatMap(({ key, size }) => {
    const parsed = parseObjectKey(key)
    return parsed ? [{ key, ...parsed, size, content_type: null }] : []
  })
  if (!claimed.some((o) => o.kind !== 'cover')) {
    throw new Error('本地没有原文件，桶里也没有这条作品的视频或图片')
  }
  return claimed
}

/** 上传途中作品被删：把这次传上去 / 认领到的对象删掉（尽力而为） */
async function discardObjects(config: StorageConfig, keys: string[]): Promise<void> {
  for (const key of keys) {
    try {
      await deleteObject(config, key)
    } catch (error) {
      console.warn(`[Storage] 删除无主对象失败 ${key}:`, (error as Error).message)
    }
  }
}

async function uploadPost(
  config: StorageConfig,
  job: QueuedPost,
  state: UploadState
): Promise<void> {
  try {
    const local = localObjectsOf(job)
    const objects = local
      ? await syncPostObjects(local, createObjectStore(config))
      : await claimFromBucket(config, job)
    if (state.abandoned) {
      if (state.abandoned === 'delete')
        await discardObjects(
          config,
          objects.map((o) => o.key)
        )
      return
    }
    recordPostSynced(job.aweme_id, objects, local ? 'synced' : 'cloud_only')
  } catch (error) {
    if (state.abandoned) return
    const message = (error as Error).message || String(error)
    console.warn(`[Storage] 作品 ${job.aweme_id} 上传失败:`, message)
    try {
      markUploadFailed(job.aweme_id, message)
    } catch (dbError) {
      console.error('[Storage] 记录上传失败状态出错:', (dbError as Error).message)
    }
  }
}

export function initStorageUploader(): void {
  const interrupted = requeueInterruptedUploads()
  if (interrupted > 0) console.log(`[Storage] 恢复 ${interrupted} 个上次未完成的上传`)

  appEvents.on('script-hook', (event: { hook: string; post?: { awemeId: string } }) => {
    if (event.hook !== 'post.downloaded' || !event.post) return
    if (!loadStorageConfig()?.enabled) return
    try {
      enqueuePosts([event.post.awemeId])
      kickUploads()
    } catch (error) {
      // 入队失败不能影响下载本身
      console.warn('[Storage] 新作品入队失败:', (error as Error).message)
    }
  })

  // 延后几秒再开跑，让窗口先起来
  setTimeout(kickUploads, 5000)
  setInterval(() => {
    if (!loadStorageConfig()?.enabled) return
    try {
      if (requeueFailedForRetry(AUTO_RETRY_MAX_ATTEMPTS) > 0) kickUploads()
    } catch (error) {
      console.warn('[Storage] 自动重试失败的上传出错:', (error as Error).message)
    }
  }, AUTO_RETRY_INTERVAL_MS)
  startAutoPrune()
}
