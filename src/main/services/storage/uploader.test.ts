import { beforeEach, describe, expect, it, vi } from 'vitest'

const job = { aweme_id: 'A1', sec_uid: 'SEC', folder_name: 'A1' }
const synced = [{ key: 'creators/SEC/posts/A1/video.mp4', kind: 'video', idx: 0, size: 1 }]

let queue: (typeof job)[] = []
const recordPostSynced = vi.fn()
const markUploadFailed = vi.fn()
const deleteObject = vi.fn(async () => undefined)
let releaseSync: () => void = () => undefined
let failSync = false

vi.mock('../../database', () => ({
  claimNextUpload: () => queue.shift() ?? null,
  enqueuePosts: vi.fn(),
  markUploadFailed: (...args: unknown[]) => markUploadFailed(...args),
  recordPostSynced: (...args: unknown[]) => recordPostSynced(...args),
  requeueFailedForRetry: vi.fn(() => 0),
  requeueInterruptedUploads: vi.fn(() => 0)
}))
vi.mock('../app-events', () => ({ appEvents: { on: vi.fn() } }))
vi.mock('../media', () => ({ resolvePostFolder: () => null }))
vi.mock('./config', () => ({ loadStorageConfig: () => ({ enabled: true, concurrency: 1 }) }))
vi.mock('./prune', () => ({ startAutoPrune: vi.fn() }))
vi.mock('./sync-post', () => ({ syncPostObjects: vi.fn() }))
// 本地目录不在 → 走桶里认领；用一个可控的 promise 模拟「上传进行中」
vi.mock('./client', () => ({
  createObjectStore: vi.fn(),
  deleteObject: (...args: unknown[]) => deleteObject(...(args as [])),
  listObjects: () =>
    new Promise((resolve, reject) => {
      releaseSync = () =>
        failSync
          ? reject(new Error('net'))
          : resolve(synced.map(({ key, size }) => ({ key, size })))
    })
}))

const { abandonUpload, kickUploads } = await import('./uploader')

const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0))

beforeEach(() => {
  queue = [job]
  failSync = false
  recordPostSynced.mockReset()
  markUploadFailed.mockReset()
  deleteObject.mockClear()
})

describe('上传途中作品被删除 / 重下', () => {
  it('正常完成时写记录', async () => {
    kickUploads()
    releaseSync()
    await flush()
    expect(recordPostSynced).toHaveBeenCalledWith('A1', expect.any(Array), 'cloud_only')
  })

  it('删除：不写记录，并删掉这次认领 / 上传的对象', async () => {
    kickUploads()
    abandonUpload('A1', 'delete')
    releaseSync()
    await flush()
    expect(recordPostSynced).not.toHaveBeenCalled()
    expect(deleteObject).toHaveBeenCalledWith(expect.anything(), synced[0].key)
  })

  it('重下：不写记录，云端对象留着', async () => {
    kickUploads()
    abandonUpload('A1', 'forget')
    releaseSync()
    await flush()
    expect(recordPostSynced).not.toHaveBeenCalled()
    expect(deleteObject).not.toHaveBeenCalled()
  })

  it('放弃后上传失败也不再记失败状态（队列行已经被删了）', async () => {
    failSync = true
    kickUploads()
    abandonUpload('A1', 'delete')
    releaseSync()
    await flush()
    expect(markUploadFailed).not.toHaveBeenCalled()
  })

  it('不在上传的作品调用 abandonUpload 没有副作用', async () => {
    abandonUpload('A1', 'delete')
    kickUploads()
    releaseSync()
    await flush()
    expect(recordPostSynced).toHaveBeenCalled()
  })
})
