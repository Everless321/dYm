import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const executeJavaScriptMock = vi.fn()
const createdWindows: Array<{
  destroyed: boolean
  isDestroyed: () => boolean
  destroy: () => void
  loadURL: () => Promise<void>
  webContents: {
    setUserAgent: () => void
    executeJavaScript: (script: string) => Promise<unknown>
  }
}> = []

vi.mock('electron', () => ({
  BrowserWindow: class {
    destroyed = false
    webContents = {
      setUserAgent: vi.fn(),
      executeJavaScript: (script: string): Promise<unknown> => executeJavaScriptMock(script)
    }
    constructor() {
      createdWindows.push(this)
    }
    isDestroyed = (): boolean => this.destroyed
    destroy = (): void => {
      this.destroyed = true
    }
    loadURL = async (): Promise<void> => {}
  },
  session: {
    fromPartition: () => ({
      setUserAgent: vi.fn(),
      cookies: {
        get: async () => [],
        set: async () => {}
      }
    })
  },
  screen: { getPrimaryDisplay: () => ({ size: { width: 1440, height: 900 } }) }
}))
vi.mock('../../database', () => ({ getSetting: () => 'sessionid=s1' }))
vi.mock('./client-hints', () => ({
  applyClientHints: vi.fn(),
  installClientHintHeaders: vi.fn()
}))
vi.mock('./device', () => ({
  getDeviceProfile: () => ({ os: 'mac', browser: 'chrome', browserVersion: '142.0.0.0' })
}))
vi.mock('./risk-alert', () => ({ recordDouyinRisk: vi.fn() }))
vi.mock('../../utils/block-protocols', () => ({ blockCustomProtocols: vi.fn() }))
vi.mock('../../utils/user-agent', () => ({ getBrowserUserAgent: () => 'Mozilla/5.0' }))

const { closePage, fetchGuarded, selectCookiesToInject } = await import('./page')

describe('selectCookiesToInject', () => {
  it('分区已有同一 sessionid 时跳过注入，避免覆写原生属性', () => {
    const raw = 'sessionid=s1; d_ticket=dt1; ttwid=tw1'
    const existing = [
      { name: 'sessionid', value: 's1', hostOnly: false },
      { name: 's_v_web_id', value: 'sv1', hostOnly: true }
    ]
    expect(selectCookiesToInject(raw, existing)).toEqual([])
  })

  it('分区无 sessionid 或 sessionid 不同时，注入常规认证 Cookie', () => {
    const raw = 'sessionid=s2; d_ticket=dt2; x_tt_token=xt2; ttwid=tw2'
    expect(selectCookiesToInject(raw, [])).toEqual([
      { name: 'sessionid', value: 's2' },
      { name: 'd_ticket', value: 'dt2' },
      { name: 'x_tt_token', value: 'xt2' },
      { name: 'ttwid', value: 'tw2' }
    ])

    const stale = [{ name: 'sessionid', value: 's1', hostOnly: false }]
    expect(selectCookiesToInject(raw, stale)).toEqual([
      { name: 'sessionid', value: 's2' },
      { name: 'd_ticket', value: 'dt2' },
      { name: 'x_tt_token', value: 'xt2' },
      { name: 'ttwid', value: 'tw2' }
    ])
  })

  it('跳过 hostOnly Cookie 和绑定本地私钥的 Ticket Guard Cookie，保留会话认证 Cookie', () => {
    const raw = [
      's_v_web_id=sv_raw',
      'bd_ticket_guard_ticket=tk',
      'bd_ticket_guard_pubKey=pk',
      '_bd_ticket_crypt_cookie=cc',
      '__security_mc_1_s_sdk_cert_key=ck',
      'bdtg_rcpt=rcpt',
      'bd-web-sign-page-guard=pg',
      'sessionid=s1',
      'd_ticket=dt1',
      'x_tt_token=xt1',
      'ttwid=tw1'
    ].join('; ')
    const existing = [{ name: 's_v_web_id', value: 'sv_host', hostOnly: true }]

    expect(selectCookiesToInject(raw, existing)).toEqual([
      { name: 'sessionid', value: 's1' },
      { name: 'd_ticket', value: 'dt1' },
      { name: 'x_tt_token', value: 'xt1' },
      { name: 'ttwid', value: 'tw1' }
    ])
  })
})

describe('fetchGuarded 队列与超时保护', () => {
  beforeEach(() => {
    createdWindows.length = 0
    executeJavaScriptMock.mockReset()
  })

  afterEach(() => {
    vi.useRealTimers()
    closePage()
  })

  it('executeJavaScript 卡死时调用 closePage 会立即中止当前请求，不死锁后续请求', async () => {
    let fetchCalls = 0
    executeJavaScriptMock.mockImplementation((script: string) => {
      if (script.includes('performance.getEntriesByType')) {
        return Promise.resolve(JSON.stringify({ params: 'aid=6383', uifid: 'u1' }))
      }
      fetchCalls++
      if (fetchCalls === 1) {
        return new Promise(() => {})
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        data: { status_code: 0, from: 'recovered' },
        text: null,
        headers: {}
      })
    })

    const first = fetchGuarded('/aweme/v1/web/aweme/collect/', {}, 'POST', { action: 0 })
    // 让 first 走完 ensurePage 并停在 requestInPage 的 executeJavaScript 上
    await vi.waitFor(() => expect(fetchCalls).toBe(1))

    closePage()
    await expect(first).rejects.toThrow('抖音页面窗口已关闭')

    const second = await fetchGuarded('/aweme/v1/web/aweme/collect/', {}, 'POST', { action: 0 })
    expect(second).toMatchObject({ status_code: 0, from: 'recovered' })
    expect(createdWindows).toHaveLength(2)
  })

  it('页面内请求超过 25s 无响应会超时销毁窗口，后续请求可在新窗口恢复', async () => {
    vi.useFakeTimers()
    let fetchCalls = 0
    executeJavaScriptMock.mockImplementation((script: string) => {
      if (script.includes('performance.getEntriesByType')) {
        return Promise.resolve(JSON.stringify({ params: 'aid=6383', uifid: 'u1' }))
      }
      fetchCalls++
      if (fetchCalls === 1) {
        return new Promise(() => {})
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        data: { status_code: 0, ok: true },
        text: null,
        headers: {}
      })
    })

    const first = fetchGuarded('/aweme/v1/web/aweme/collect/', {}, 'POST', { action: 0 })
    const rejection = expect(first).rejects.toThrow('抖音页面请求超时')

    await vi.waitFor(() => expect(fetchCalls).toBe(1))
    await vi.advanceTimersByTimeAsync(25_000)
    await rejection

    expect(createdWindows[0].destroyed).toBe(true)

    const second = await fetchGuarded('/aweme/v1/web/aweme/collect/', {}, 'POST', { action: 0 })
    expect(second).toMatchObject({ status_code: 0, ok: true })
    expect(createdWindows).toHaveLength(2)
  })
})
