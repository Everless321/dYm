import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  app: {
    getVersion: () => '3.4.0',
    getLocale: () => 'zh-CN',
    isPackaged: true
  }
}))

vi.mock('../database', () => ({
  getSetting: vi.fn(() => null)
}))

import {
  UMAMI_ENDPOINT,
  UMAMI_WEBSITE_ID,
  _resetTelemetryStateForTest,
  buildUserAgent,
  initTelemetry,
  isTelemetryEnabled,
  osNameOf,
  sendUmamiEvent,
  track
} from './telemetry'
import { getSetting } from '../database'

const getSettingMock = vi.mocked(getSetting)

describe('telemetry (Umami)', () => {
  beforeEach(() => {
    _resetTelemetryStateForTest()
  })

  it('app_started 发送一条 pageview + 一条带版本与系统的自定义事件，并复用 x-umami-cache', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = []
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init })
      return new Response(JSON.stringify({ cache: 'tok-123' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      })
    })

    await sendUmamiEvent(
      'app_started',
      undefined,
      { version: '3.4.0', platform: 'darwin', arch: 'arm64', locale: 'zh-CN', isPackaged: true },
      fetchMock
    )

    expect(calls).toHaveLength(2)
    expect(calls[0].url).toBe(UMAMI_ENDPOINT)

    const firstBody = JSON.parse(String(calls[0].init?.body))
    expect(firstBody).toEqual({
      type: 'event',
      payload: {
        website: UMAMI_WEBSITE_ID,
        hostname: 'dym.app',
        language: 'zh-CN',
        url: '/app/v3.4.0',
        title: 'dYm 3.4.0'
      }
    })

    const secondHeaders = calls[1].init?.headers as Record<string, string>
    expect(secondHeaders['x-umami-cache']).toBe('tok-123')
    expect(secondHeaders['User-Agent']).toBe(buildUserAgent('darwin'))

    const secondBody = JSON.parse(String(calls[1].init?.body))
    expect(secondBody.payload.name).toBe('app_started')
    expect(secondBody.payload.data).toEqual({
      version: '3.4.0',
      os: 'macOS',
      arch: 'arm64'
    })
  })

  it('download_finished 只发一条自定义事件并透传业务字段', async () => {
    const fetchMock = vi.fn(
      async (_url: string, _init?: RequestInit) => new Response(JSON.stringify({}), { status: 200 })
    )

    await sendUmamiEvent(
      'download_finished',
      { kind: 'sync', source: 'schedule', videos: 5, status: 'completed' },
      { version: '3.4.0', platform: 'win32', arch: 'x64', locale: 'zh-CN', isPackaged: true },
      fetchMock
    )

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const body = JSON.parse(String(fetchMock.mock.calls[0][1]?.body))
    expect(body.payload.name).toBe('download_finished')
    expect(body.payload.data).toEqual({
      version: '3.4.0',
      os: 'Windows',
      arch: 'x64',
      kind: 'sync',
      source: 'schedule',
      videos: 5,
      status: 'completed'
    })
  })

  it('网络报错或 HTTP/2 断流时静默吞掉，绝不抛出未捕获异常', async () => {
    const fetchMock = vi.fn(async () => {
      throw new Error('net::ERR_HTTP2_PROTOCOL_ERROR')
    })

    await expect(
      sendUmamiEvent(
        'live_record_started',
        undefined,
        { version: '3.4.0', platform: 'linux', arch: 'x64', locale: 'en-US', isPackaged: false },
        fetchMock
      )
    ).resolves.toBeUndefined()
    expect(osNameOf('linux')).toBe('Linux')
  })

  it('默认开启遥测，设置 telemetry_enabled=false 后立即停止上报', () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(JSON.stringify({}), { status: 200 }))

    getSettingMock.mockReturnValue(null)
    expect(isTelemetryEnabled()).toBe(true)

    initTelemetry()
    track('analysis_started')
    expect(fetchSpy).toHaveBeenCalledTimes(1)

    getSettingMock.mockReturnValue('false')
    expect(isTelemetryEnabled()).toBe(false)

    track('live_record_started')
    expect(fetchSpy).toHaveBeenCalledTimes(1)

    fetchSpy.mockRestore()
  })
})
