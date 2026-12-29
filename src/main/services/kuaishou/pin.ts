import type { KuaishouWork } from 'polydl'

/**
 * 快手创作者投稿列表用原始 feed 的 photo.profileUserTopPhoto 标记置顶作品
 * （visionProfilePhotoList 的 photoContent 字段；REST profile/feed 的 photo 同样带该字段）。
 * normalizeWork 只保留固定字段，这个标记只能从 work.raw 读；兼容布尔 / 0-1 / 字符串。
 */
export function isKuaishouPinnedWork(work: KuaishouWork): boolean {
  const raw = work.raw
  if (!raw || typeof raw !== 'object') return false
  const record = raw as Record<string, unknown>
  const photo =
    record.photo && typeof record.photo === 'object'
      ? (record.photo as Record<string, unknown>)
      : record
  const flag = photo.profileUserTopPhoto ?? record.profileUserTopPhoto
  return flag === true || flag === 1 || flag === '1' || flag === 'true'
}
