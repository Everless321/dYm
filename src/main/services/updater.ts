import { autoUpdater, UpdateInfo } from 'electron-updater'
import { app, BrowserWindow, ipcMain } from 'electron'
import { is } from '@electron-toolkit/utils'
import { readFileSync } from 'fs'
import { join } from 'path'
import {
  cleanupStagedMacUpdate,
  downloadAndStageMacUpdate,
  launchMacUpdateHelper,
  type StagedMacUpdate
} from './mac-updater'

const DEFAULT_GITHUB_OWNER = 'Everless321'
const DEFAULT_GITHUB_REPO = 'dYm'

export interface UpdateStatus {
  status: 'checking' | 'available' | 'not-available' | 'downloading' | 'downloaded' | 'error'
  info?: UpdateInfo
  progress?: number
  error?: string
}

let mainWindow: BrowserWindow | null = null
let updaterInitialized = false
let pendingMacUpdateInfo: UpdateInfo | null = null
let stagedMacUpdate: StagedMacUpdate | null = null
let macDownloading = false
let macInstallLaunched = false

function useCustomMacUpdater(): boolean {
  return process.platform === 'darwin'
}

export function isNightlyVersion(version: string): boolean {
  return /-nightly(\.|$)/.test(version)
}

function stripOptionalQuotes(value: string): string {
  const trimmed = value.trim()
  if (
    (trimmed.startsWith("'") && trimmed.endsWith("'")) ||
    (trimmed.startsWith('"') && trimmed.endsWith('"'))
  ) {
    return trimmed.slice(1, -1).trim()
  }
  return trimmed
}

export function parseGitHubRepoFromUpdateConfig(
  yamlText: string
): { owner: string; repo: string } | null {
  const ownerMatch = yamlText.match(/^owner:\s*(.+)$/m)
  const repoMatch = yamlText.match(/^repo:\s*(.+)$/m)
  if (!ownerMatch || !repoMatch) return null

  const owner = stripOptionalQuotes(ownerMatch[1])
  const repo = stripOptionalQuotes(repoMatch[1])
  if (!owner || !repo) return null

  return { owner, repo }
}

function readAppUpdateYml(): string | undefined {
  if (!process.resourcesPath) return undefined
  try {
    return readFileSync(join(process.resourcesPath, 'app-update.yml'), 'utf-8')
  } catch {
    return undefined
  }
}

export function resolveNightlyFeedUrl(appUpdateYmlContent?: string): string {
  const parsed = appUpdateYmlContent ? parseGitHubRepoFromUpdateConfig(appUpdateYmlContent) : null
  const owner = parsed?.owner ?? DEFAULT_GITHUB_OWNER
  const repo = parsed?.repo ?? DEFAULT_GITHUB_REPO
  return `https://github.com/${owner}/${repo}/releases/download/nightly`
}

function sendStatus(status: UpdateStatus): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('updater:status', status)
  }
}

// 注册 IPC handlers（开发和生产环境都需要）
export function registerUpdaterHandlers(): void {
  ipcMain.handle('updater:check', async () => {
    if (is.dev) {
      throw new Error('开发环境不支持自动更新')
    }
    try {
      const result = await autoUpdater.checkForUpdates()
      // 没有新版本时 updateInfo 仍是最新版（即当前版本）的信息，不能直接返回
      if (result?.isUpdateAvailable) {
        pendingMacUpdateInfo = result.updateInfo
        return result.updateInfo
      }
      pendingMacUpdateInfo = null
      return undefined
    } catch (error) {
      console.error('[Updater] Check failed:', error)
      throw error
    }
  })

  ipcMain.handle('updater:download', async () => {
    if (is.dev) {
      throw new Error('开发环境不支持自动更新')
    }

    if (useCustomMacUpdater()) {
      if (macDownloading) {
        throw new Error('正在下载更新，请稍候')
      }
      macDownloading = true
      try {
        let info = pendingMacUpdateInfo
        if (!info) {
          const checked = await autoUpdater.checkForUpdates()
          if (checked?.isUpdateAvailable) {
            info = checked.updateInfo
            pendingMacUpdateInfo = info
          }
        }
        if (!info) {
          throw new Error('当前没有可下载的新版本，请先检查更新')
        }

        const repo = parseGitHubRepoFromUpdateConfig(readAppUpdateYml() ?? '')
        const staged = await downloadAndStageMacUpdate({
          info,
          repo,
          isNightly: isNightlyVersion(app.getVersion()),
          onProgress: (progress) => sendStatus({ status: 'downloading', progress })
        })

        cleanupStagedMacUpdate(stagedMacUpdate)
        stagedMacUpdate = staged
        macInstallLaunched = false
        sendStatus({ status: 'downloaded', info })
      } catch (error) {
        console.error('[Updater] macOS download failed:', error)
        sendStatus({ status: 'error', error: (error as Error).message || String(error) })
        throw error
      } finally {
        macDownloading = false
      }
      return
    }

    try {
      await autoUpdater.downloadUpdate()
    } catch (error) {
      console.error('[Updater] Download failed:', error)
      throw error
    }
  })

  ipcMain.handle('updater:install', () => {
    if (is.dev) {
      throw new Error('开发环境不支持自动更新')
    }

    if (useCustomMacUpdater()) {
      if (!stagedMacUpdate) {
        throw new Error('更新包尚未准备就绪，请重新下载')
      }
      if (macInstallLaunched) return
      macInstallLaunched = true
      launchMacUpdateHelper(stagedMacUpdate, { relaunch: true })
      app.quit()
      return
    }

    autoUpdater.quitAndInstall()
  })

  ipcMain.handle('updater:getCurrentVersion', () => {
    return app.getVersion()
  })
}

// 初始化 autoUpdater（仅生产环境）
export function initUpdater(win: BrowserWindow): void {
  mainWindow = win
  if (updaterInitialized) return
  updaterInitialized = true

  // 不自动下载，让用户确认
  autoUpdater.autoDownload = false
  // macOS 走自定义原子替换，禁用 Squirrel.Mac 的退出自动安装
  autoUpdater.autoInstallOnAppQuit = !useCustomMacUpdater()

  if (useCustomMacUpdater() && typeof app.on === 'function') {
    app.on('will-quit', () => {
      if (stagedMacUpdate && !macInstallLaunched) {
        macInstallLaunched = true
        launchMacUpdateHelper(stagedMacUpdate, { relaunch: false })
      }
    })
  }

  if (isNightlyVersion(app.getVersion())) {
    autoUpdater.setFeedURL({
      provider: 'generic',
      url: resolveNightlyFeedUrl(readAppUpdateYml()),
      // electron-builder 在 github publish 下各平台清单名固定为 latest*.yml
      channel: 'latest',
      useMultipleRangeRequest: false
    })
  }

  autoUpdater.on('checking-for-update', () => {
    sendStatus({ status: 'checking' })
  })

  autoUpdater.on('update-available', (info) => {
    pendingMacUpdateInfo = info
    sendStatus({ status: 'available', info })
  })

  autoUpdater.on('update-not-available', (info) => {
    pendingMacUpdateInfo = null
    sendStatus({ status: 'not-available', info })
  })

  autoUpdater.on('download-progress', (progress) => {
    sendStatus({ status: 'downloading', progress: progress.percent })
  })

  autoUpdater.on('update-downloaded', (info) => {
    sendStatus({ status: 'downloaded', info })
  })

  autoUpdater.on('error', (err) => {
    sendStatus({ status: 'error', error: err.message })
  })
}
