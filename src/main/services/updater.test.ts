import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { BrowserWindow } from 'electron'

const mockState = vi.hoisted(() => ({
  appVersion: '3.4.0',
  isDev: false,
  appUpdateYml: '' as string | Error,
  ipcHandlers: new Map<string, (...args: unknown[]) => unknown>(),
  setFeedURL: vi.fn(),
  checkForUpdates: vi.fn(),
  downloadUpdate: vi.fn(),
  quitAndInstall: vi.fn(),
  on: vi.fn()
}))

vi.mock('electron', () => ({
  app: {
    getVersion: () => mockState.appVersion
  },
  BrowserWindow: class {},
  ipcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => unknown) => {
      mockState.ipcHandlers.set(channel, handler)
    }
  }
}))

vi.mock('@electron-toolkit/utils', () => ({
  is: {
    get dev() {
      return mockState.isDev
    }
  }
}))

vi.mock('electron-updater', () => ({
  autoUpdater: {
    autoDownload: true,
    autoInstallOnAppQuit: false,
    setFeedURL: mockState.setFeedURL,
    checkForUpdates: mockState.checkForUpdates,
    downloadUpdate: mockState.downloadUpdate,
    quitAndInstall: mockState.quitAndInstall,
    on: mockState.on
  }
}))

vi.mock('fs', () => ({
  readFileSync: vi.fn(() => {
    if (mockState.appUpdateYml instanceof Error) {
      throw mockState.appUpdateYml
    }
    return mockState.appUpdateYml
  })
}))

const mockWindow = {
  isDestroyed: () => false,
  webContents: {
    send: vi.fn()
  }
} as unknown as BrowserWindow

describe('updater service', () => {
  beforeEach(() => {
    vi.resetModules()
    mockState.appVersion = '3.4.0'
    mockState.isDev = false
    mockState.appUpdateYml = ''
    mockState.ipcHandlers.clear()
    mockState.setFeedURL.mockReset()
    mockState.checkForUpdates.mockReset()
    mockState.downloadUpdate.mockReset()
    mockState.quitAndInstall.mockReset()
    mockState.on.mockReset()
  })

  it('isNightlyVersion detects nightly semver strings accurately', async () => {
    const { isNightlyVersion } = await import('./updater')
    expect(isNightlyVersion('3.4.0-nightly.20261112')).toBe(true)
    expect(isNightlyVersion('3.4.0-nightly.202611250730')).toBe(true)
    expect(isNightlyVersion('3.4.0')).toBe(false)
    expect(isNightlyVersion('3.4.0-beta.1')).toBe(false)
  })

  it('parseGitHubRepoFromUpdateConfig & resolveNightlyFeedUrl handle plain, quoted, and fallback configs', async () => {
    const { parseGitHubRepoFromUpdateConfig, resolveNightlyFeedUrl } = await import('./updater')

    expect(
      parseGitHubRepoFromUpdateConfig('provider: github\nowner: myorg\nrepo: myrepo\n')
    ).toEqual({ owner: 'myorg', repo: 'myrepo' })

    expect(
      parseGitHubRepoFromUpdateConfig('owner: "quoted-org"\nrepo: \'quoted-repo\'\n')
    ).toEqual({ owner: 'quoted-org', repo: 'quoted-repo' })

    expect(parseGitHubRepoFromUpdateConfig('provider: generic\nurl: https://example.com')).toBeNull()

    expect(resolveNightlyFeedUrl('owner: myorg\nrepo: myrepo\n')).toBe(
      'https://github.com/myorg/myrepo/releases/download/nightly'
    )
    expect(resolveNightlyFeedUrl(undefined)).toBe(
      'https://github.com/Everless321/dYm/releases/download/nightly'
    )
    expect(resolveNightlyFeedUrl('invalid yaml without owner')).toBe(
      'https://github.com/Everless321/dYm/releases/download/nightly'
    )
  })

  it('initUpdater configures generic nightly feed once on nightly versions', async () => {
    mockState.appVersion = '3.4.0-nightly.202611250730'
    mockState.appUpdateYml = 'provider: github\nowner: myorg\nrepo: myrepo\n'
    const originalResourcesPath = Object.getOwnPropertyDescriptor(process, 'resourcesPath')
    Object.defineProperty(process, 'resourcesPath', {
      value: '/mock-resources',
      configurable: true
    })

    try {
      const { initUpdater } = await import('./updater')
      initUpdater(mockWindow)
      initUpdater(mockWindow)

      expect(mockState.setFeedURL).toHaveBeenCalledTimes(1)
      expect(mockState.setFeedURL).toHaveBeenCalledWith({
        provider: 'generic',
        url: 'https://github.com/myorg/myrepo/releases/download/nightly',
        channel: 'nightly',
        useMultipleRangeRequest: false
      })
      expect(mockState.on).toHaveBeenCalledTimes(6)
    } finally {
      if (originalResourcesPath) {
        Object.defineProperty(process, 'resourcesPath', originalResourcesPath)
      } else {
        delete (process as { resourcesPath?: string }).resourcesPath
      }
    }
  })

  it('initUpdater does not override feedURL on stable versions', async () => {
    mockState.appVersion = '3.4.0'

    const { initUpdater } = await import('./updater')
    initUpdater(mockWindow)

    expect(mockState.setFeedURL).not.toHaveBeenCalled()
    expect(mockState.on).toHaveBeenCalledTimes(6)
  })

  it('updater:check works on nightly versions and returns updateInfo only when available', async () => {
    mockState.appVersion = '3.4.0-nightly.202611250730'
    const { registerUpdaterHandlers } = await import('./updater')
    registerUpdaterHandlers()

    const checkHandler = mockState.ipcHandlers.get('updater:check')
    expect(checkHandler).toBeDefined()

    const fakeInfo = { version: '3.4.0-nightly.202611260400' }
    mockState.checkForUpdates.mockResolvedValueOnce({
      isUpdateAvailable: true,
      updateInfo: fakeInfo
    })
    await expect(checkHandler!()).resolves.toEqual(fakeInfo)

    mockState.checkForUpdates.mockResolvedValueOnce({
      isUpdateAvailable: false,
      updateInfo: fakeInfo
    })
    await expect(checkHandler!()).resolves.toBeUndefined()
  })
})
