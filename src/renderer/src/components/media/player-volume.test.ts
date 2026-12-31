import { describe, expect, it, vi } from 'vitest'
import {
  PLAYER_VOLUME_STORAGE_KEY,
  createMediaPreferenceTracker,
  loadPlayerVolumePreference,
  parsePlayerVolumePreference,
  savePlayerVolumePreference
} from './player-volume'

function memoryStorage(initial?: string): {
  getItem: (key: string) => string | null
  setItem: (key: string, value: string) => void
  data: Map<string, string>
} {
  const data = new Map<string, string>()
  if (initial !== undefined) data.set(PLAYER_VOLUME_STORAGE_KEY, initial)
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value)
    }
  }
}

describe('player volume preference', () => {
  it('缺省与非法存储回落到 1 / 未静音，0 音量必须原样保留', () => {
    expect(parsePlayerVolumePreference(null)).toEqual({ volume: 1, muted: false })
    expect(parsePlayerVolumePreference('')).toEqual({ volume: 1, muted: false })
    expect(parsePlayerVolumePreference('not json')).toEqual({ volume: 1, muted: false })
    expect(parsePlayerVolumePreference('{}')).toEqual({ volume: 1, muted: false })
    expect(parsePlayerVolumePreference('{"volume":"0.5"}')).toEqual({
      volume: 1,
      muted: false
    })
    expect(parsePlayerVolumePreference('{"volume":0,"muted":false}')).toEqual({
      volume: 0,
      muted: false
    })
    expect(parsePlayerVolumePreference('{"volume":0,"muted":true}')).toEqual({
      volume: 0,
      muted: true
    })
    expect(parsePlayerVolumePreference('{"volume":1.5,"muted":true}')).toEqual({
      volume: 1,
      muted: true
    })
    expect(parsePlayerVolumePreference('{"volume":-1}')).toEqual({ volume: 0, muted: false })
  })

  it('保存后读回保持音量与静音分离，0 不被覆盖', () => {
    const storage = memoryStorage()
    savePlayerVolumePreference({ volume: 0, muted: false }, storage)
    expect(storage.data.get(PLAYER_VOLUME_STORAGE_KEY)).toBe('{"volume":0,"muted":false}')
    expect(loadPlayerVolumePreference(storage)).toEqual({ volume: 0, muted: false })
    savePlayerVolumePreference({ volume: 0.35, muted: true }, storage)
    expect(loadPlayerVolumePreference(storage)).toEqual({ volume: 0.35, muted: true })
  })

  it('存储读写抛错时静默回退', () => {
    const broken = {
      getItem: vi.fn(() => {
        throw new Error('denied')
      }),
      setItem: vi.fn(() => {
        throw new Error('denied')
      })
    }
    expect(loadPlayerVolumePreference(broken)).toEqual({ volume: 1, muted: false })
    expect(() => savePlayerVolumePreference({ volume: 0.2, muted: true }, broken)).not.toThrow()
  })

  it('新元素默认值事件不覆盖已保存基准，只有真实变化才回传', () => {
    const tracker = createMediaPreferenceTracker()
    const fresh = { volume: 1, muted: false }
    expect(tracker.readChange(fresh)).toBeNull()
    tracker.apply(fresh, { volume: 0.4, muted: true })
    expect(fresh.volume).toBe(0.4)
    expect(fresh.muted).toBe(true)
    expect(tracker.readChange(fresh)).toBeNull()
    fresh.volume = 0
    expect(tracker.readChange(fresh)).toEqual({ volume: 0, muted: true })
    expect(tracker.readChange(fresh)).toBeNull()
    fresh.muted = false
    expect(tracker.readChange(fresh)).toEqual({ volume: 0, muted: false })
  })
})
