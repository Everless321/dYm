import { app } from 'electron'
import { existsSync, readdirSync, statSync } from 'fs'
import { join, normalize, resolve, sep } from 'path'
import { getSetting } from '../database'
import { findCloudCover, findCloudMediaFiles } from './storage/remote-media'

export interface MediaFiles {
  type: 'video' | 'images'
  video?: string
  images?: string[]
  imageVideos?: (string | null)[]
  cover?: string
  music?: string
  /** 本地媒体文件总大小（字节）；云端媒体没有本地大小，为 undefined */
  size?: number
}

export function getDownloadPath(): string {
  const customPath = getSetting('download_path')
  if (customPath && customPath.trim()) {
    return customPath
  }
  return join(app.getPath('userData'), 'Download', 'post')
}

export function toUrlPath(filePath: string): string {
  if (process.platform === 'win32') {
    return '/' + filePath.replace(/\\/g, '/')
  }
  return filePath
}

export function fromUrlPath(filePath: string): string {
  if (process.platform === 'win32' && /^\/[A-Za-z]:/.test(filePath)) {
    return normalize(filePath.slice(1))
  }
  return normalize(filePath)
}

export function isPathInDownloadRoot(filePath: string): boolean {
  const downloadRoot = resolve(fromUrlPath(getDownloadPath()))
  const resolvedPath = resolve(fromUrlPath(filePath))
  return resolvedPath === downloadRoot || resolvedPath.startsWith(downloadRoot + sep)
}

/** 作品的本地目录；新命名就是 awemeId，旧命名（{date}_{nick}_{id}）按后缀匹配 */
export function resolvePostFolder(secUid: string, folderName: string): string | null {
  const basePath = join(getDownloadPath(), secUid)
  if (!existsSync(basePath)) return null

  const exactPath = join(basePath, folderName)
  if (existsSync(exactPath)) return exactPath

  try {
    const folders = readdirSync(basePath)
    const match = folders.find((f) => f.endsWith(folderName) || f.includes(`_${folderName}`))
    return match ? join(basePath, match) : null
  } catch {
    return null
  }
}

export function findMediaFiles(
  secUid: string,
  folderName: string,
  awemeType: number
): MediaFiles | null {
  const targetFolder = resolvePostFolder(secUid, folderName)
  // 本地没有（已迁到对象存储并清理）就用云端地址
  if (!targetFolder) return findCloudMediaFiles(secUid, folderName, awemeType)

  const local = readLocalMediaFiles(targetFolder, awemeType)
  const lacksMedia = local && (local.type === 'images' ? !local.images?.length : !local.video)
  if (lacksMedia) {
    // 本地清理到只剩封面：媒体用云端地址，封面仍用本地的（列表秒开）
    const cloud = findCloudMediaFiles(secUid, folderName, awemeType)
    if (cloud) return { ...cloud, cover: local.cover ?? cloud.cover }
  }
  return local
}

function readLocalMediaFiles(targetFolder: string, awemeType: number): MediaFiles | null {
  try {
    const files = readdirSync(targetFolder)
    const coverFile = files.find((f) => f.includes('_cover.'))
    const cover = coverFile ? toUrlPath(join(targetFolder, coverFile)) : undefined
    const musicFile = files.find((f) => /\.(mp3|m4a|aac|wav|ogg)$/i.test(f))
    const music = musicFile ? toUrlPath(join(targetFolder, musicFile)) : undefined

    if (awemeType === 68) {
      const imageFiles = files
        .filter((f) => /\.(webp|jpg|jpeg|png)$/i.test(f) && !f.includes('_cover'))
        .sort()
      const videoFiles = files.filter((f) => /\.mp4$/i.test(f)).sort()
      const stripExt = (f: string): string => f.replace(/\.[^.]+$/, '')
      const extractIndex = (f: string): string | null => {
        const m = stripExt(f).match(/(\d+)(?!.*\d)/)
        return m ? m[1] : null
      }

      const videoByBase = new Map<string, string>()
      const videoByIndex = new Map<string, string>()
      const usedVideos = new Set<string>()
      for (const v of videoFiles) {
        videoByBase.set(stripExt(v), v)
        const idx = extractIndex(v)
        if (idx !== null && !videoByIndex.has(idx)) videoByIndex.set(idx, v)
      }

      const images = imageFiles.map((f) => toUrlPath(join(targetFolder, f)))
      const imageVideos: (string | null)[] = imageFiles.map((f) => {
        const baseMatch = videoByBase.get(stripExt(f))
        if (baseMatch && !usedVideos.has(baseMatch)) {
          usedVideos.add(baseMatch)
          return toUrlPath(join(targetFolder, baseMatch))
        }
        const idx = extractIndex(f)
        if (idx !== null) {
          const idxMatch = videoByIndex.get(idx)
          if (idxMatch && !usedVideos.has(idxMatch)) {
            usedVideos.add(idxMatch)
            return toUrlPath(join(targetFolder, idxMatch))
          }
        }
        return null
      })
      // 位置兜底：仍未配对的图片，按剩余视频顺序补齐
      const remainingVideos = videoFiles.filter((v) => !usedVideos.has(v))
      if (remainingVideos.length > 0) {
        let cursor = 0
        for (let i = 0; i < imageVideos.length && cursor < remainingVideos.length; i++) {
          if (imageVideos[i] === null) {
            imageVideos[i] = toUrlPath(join(targetFolder, remainingVideos[cursor++]))
          }
        }
      }
      return { type: 'images', images, imageVideos, cover, music, size: folderSize(targetFolder) }
    }

    const videoFile = files.find((f) => /\.(mp4|mov|avi)$/i.test(f))
    const video = videoFile ? toUrlPath(join(targetFolder, videoFile)) : undefined
    return { type: 'video', video, cover, size: video ? folderSize(targetFolder) : undefined }
  } catch {
    return null
  }
}

function folderSize(targetFolder: string): number | undefined {
  try {
    return readdirSync(targetFolder).reduce(
      (total, f) => total + statSync(join(targetFolder, f)).size,
      0
    )
  } catch {
    return undefined
  }
}

export function findCoverFile(secUid: string, folderName: string): string | null {
  const basePath = join(getDownloadPath(), secUid)
  if (!existsSync(basePath)) return findCloudCover(secUid, folderName)

  const exactPath = join(basePath, folderName)
  if (existsSync(exactPath)) {
    // 目录存在但没有封面就到此为止：再去扫整个作者目录（几千项）也找不到别的，
    // 首页一页里几十个「无封面」作品会让主线程卡秒级
    try {
      const files = readdirSync(exactPath)
      const coverFile = files.find((f) => f.includes('_cover.'))
      return coverFile ? toUrlPath(join(exactPath, coverFile)) : null
    } catch {
      return null
    }
  }

  // 只有旧命名（{date}_{nick}_{id}）的目录才需要按后缀匹配
  try {
    const folders = readdirSync(basePath)
    for (const folder of folders) {
      if (folder.endsWith(folderName) || folder.includes(`_${folderName}`)) {
        const folderPath = join(basePath, folder)
        const files = readdirSync(folderPath)
        const coverFile = files.find((f) => f.includes('_cover.'))
        if (coverFile) return toUrlPath(join(folderPath, coverFile))
      }
    }
  } catch {
    return null
  }

  return findCloudCover(secUid, folderName)
}
