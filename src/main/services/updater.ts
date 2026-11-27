import { autoUpdater, UpdateInfo } from 'electron-updater'
import { app, BrowserWindow, ipcMain } from 'electron'
import { is } from '@electron-toolkit/utils'
import { readFileSync } from 'fs'
import { join } from 'path'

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
      return result?.isUpdateAvailable ? result.updateInfo : undefined
    } catch (error) {
      console.error('[Updater] Check failed:', error)
      throw error
    }
  })

  ipcMain.handle('updater:download', async () => {
    if (is.dev) {
      throw new Error('开发环境不支持自动更新')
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
  autoUpdater.autoInstallOnAppQuit = true

  if (isNightlyVersion(app.getVersion())) {
    let appUpdateYml: string | undefined
    if (process.resourcesPath) {
      try {
        appUpdateYml = readFileSync(join(process.resourcesPath, 'app-update.yml'), 'utf-8')
      } catch {
        appUpdateYml = undefined
      }
    }
    autoUpdater.setFeedURL({
      provider: 'generic',
      url: resolveNightlyFeedUrl(appUpdateYml),
      // electron-builder 在 github publish 下各平台清单名固定为 latest*.yml
      channel: 'latest',
      useMultipleRangeRequest: false
    })
  }

  autoUpdater.on('checking-for-update', () => {
    sendStatus({ status: 'checking' })
  })

  autoUpdater.on('update-available', (info) => {
    sendStatus({ status: 'available', info })
  })

  autoUpdater.on('update-not-available', (info) => {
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
