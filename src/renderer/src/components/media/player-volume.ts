export const PLAYER_VOLUME_STORAGE_KEY = 'media.player.audio'

export interface PlayerVolumePreference {
  volume: number
  muted: boolean
}

export const DEFAULT_PLAYER_VOLUME_PREFERENCE: PlayerVolumePreference = {
  volume: 1,
  muted: false
}

export interface VolumeStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

export interface MediaVolumeTarget {
  volume: number
  muted: boolean
}

export function clampPlayerVolume(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_PLAYER_VOLUME_PREFERENCE.volume
  return Math.min(1, Math.max(0, value))
}

export function parsePlayerVolumePreference(
  raw: string | null | undefined
): PlayerVolumePreference {
  if (!raw) return { ...DEFAULT_PLAYER_VOLUME_PREFERENCE }
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return { ...DEFAULT_PLAYER_VOLUME_PREFERENCE }
    const record = parsed as { volume?: unknown; muted?: unknown }
    if (typeof record.volume !== 'number' || !Number.isFinite(record.volume)) {
      return { ...DEFAULT_PLAYER_VOLUME_PREFERENCE }
    }
    return {
      volume: clampPlayerVolume(record.volume),
      muted: record.muted === true
    }
  } catch {
    return { ...DEFAULT_PLAYER_VOLUME_PREFERENCE }
  }
}

function resolveStorage(storage?: VolumeStorage | null): VolumeStorage | null {
  if (storage !== undefined) return storage
  try {
    return typeof localStorage === 'undefined' ? null : localStorage
  } catch {
    return null
  }
}

export function loadPlayerVolumePreference(
  storage?: VolumeStorage | null
): PlayerVolumePreference {
  const target = resolveStorage(storage)
  if (!target) return { ...DEFAULT_PLAYER_VOLUME_PREFERENCE }
  try {
    return parsePlayerVolumePreference(target.getItem(PLAYER_VOLUME_STORAGE_KEY))
  } catch {
    return { ...DEFAULT_PLAYER_VOLUME_PREFERENCE }
  }
}

export function savePlayerVolumePreference(
  pref: PlayerVolumePreference,
  storage?: VolumeStorage | null
): void {
  const target = resolveStorage(storage)
  if (!target) return
  try {
    target.setItem(
      PLAYER_VOLUME_STORAGE_KEY,
      JSON.stringify({
        volume: clampPlayerVolume(pref.volume),
        muted: pref.muted === true
      })
    )
  } catch {
    // 存储不可用时仅保留当前会话状态
  }
}

export interface MediaPreferenceTracker {
  /** 同步写入应用值并记为基准值，避免后续默认事件回写已保存值 */
  apply(target: MediaVolumeTarget, pref: PlayerVolumePreference): void
  /** 只有元素值偏离上次应用值（用户/外部改动）才返回新偏好，否则返回 null */
  readChange(target: MediaVolumeTarget): PlayerVolumePreference | null
}

export function applyPlayerVolumePreference(
  target: MediaVolumeTarget,
  pref: PlayerVolumePreference
): PlayerVolumePreference {
  const next = { volume: clampPlayerVolume(pref.volume), muted: pref.muted === true }
  target.volume = next.volume
  target.muted = next.muted
  return next
}

export function createMediaPreferenceTracker(): MediaPreferenceTracker {
  const applied = new WeakMap<MediaVolumeTarget, PlayerVolumePreference>()
  return {
    apply(target, pref) {
      applied.set(target, applyPlayerVolumePreference(target, pref))
    },
    readChange(target) {
      const last = applied.get(target)
      if (!last) return null
      const volume = clampPlayerVolume(target.volume)
      const muted = target.muted === true
      if (volume === last.volume && muted === last.muted) return null
      const next = { volume, muted }
      applied.set(target, next)
      return next
    }
  }
}
