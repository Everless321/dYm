import { app, net } from 'electron'
import type { UpdateFileInfo, UpdateInfo } from 'electron-updater'
import { createHash } from 'crypto'
import { execFile as execFileCb, spawn } from 'child_process'
import {
  accessSync,
  chmodSync,
  constants,
  createWriteStream,
  existsSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync
} from 'fs'
import { dirname, join } from 'path'
import { Readable } from 'stream'
import { pipeline } from 'stream/promises'
import { promisify } from 'util'

const execFile = promisify(execFileCb)

const DEFAULT_GITHUB_OWNER = 'Everless321'
const DEFAULT_GITHUB_REPO = 'dYm'
const DOWNLOAD_TIMEOUT_MS = 10 * 60 * 1000

export interface StagedMacUpdate {
  stageDir: string
  stagedAppPath: string
  targetAppPath: string
  scriptPath: string
  info: UpdateInfo
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

/** 脱离父进程执行的原子替换脚本：所有路径均通过位置参数传入，避免任何 shell 转义问题 */
export const MAC_APPLY_SCRIPT = `#!/bin/sh
set -u
PID="$1"
TARGET="$2"
SOURCE="$3"
STAGE_DIR="$4"
RELAUNCH="$5"
BACKUP="\${TARGET}.dym-backup.$$"

# 等待主进程优雅退出（最长 60 秒，给 SQLite / 录播 / 分析队列留足收尾时间）
i=0
while kill -0 "$PID" 2>/dev/null; do
  i=$((i + 1))
  [ "$i" -ge 120 ] && exit 1
  sleep 0.5
done

# 原子替换，第二步失败时自动回滚旧版本
if ! mv "$TARGET" "$BACKUP"; then
  exit 1
fi
if ! mv "$SOURCE" "$TARGET"; then
  mv "$BACKUP" "$TARGET" 2>/dev/null || true
  exit 1
fi

xattr -dr com.apple.quarantine "$TARGET" 2>/dev/null || true
rm -rf "$BACKUP" "$STAGE_DIR" 2>/dev/null || true

if [ "$RELAUNCH" = "1" ]; then
  open -n "$TARGET"
fi
`

export function selectMacZipFile(
  files: ReadonlyArray<UpdateFileInfo> | undefined,
  arch: string
): UpdateFileInfo {
  const zips = (files ?? []).filter((f) => typeof f.url === 'string' && /\.zip$/i.test(f.url))
  if (zips.length === 0) {
    throw new Error('更新清单里没有找到 macOS 的 .zip 安装包')
  }

  if (arch === 'arm64') {
    const armZip = zips.find((f) => /(?:^|[-_.])arm64(?:[-_.]|$)/i.test(f.url))
    if (armZip) return armZip
    throw new Error('更新清单里没有找到 Apple Silicon (arm64) 的 .zip 安装包')
  }

  const x64Zip =
    zips.find((f) => /(?:^|[-_.])x64(?:[-_.]|$)/i.test(f.url)) ??
    zips.find((f) => !/(?:^|[-_.])arm64(?:[-_.]|$)/i.test(f.url))
  if (x64Zip) return x64Zip
  throw new Error(`更新清单里没有找到适配当前架构（${arch}）的 .zip 安装包`)
}

export function resolveMacDownloadUrl(
  fileUrl: string,
  version: string,
  repo: { owner: string; repo: string } | null,
  isNightly: boolean
): string {
  if (/^https?:\/\//i.test(fileUrl)) return fileUrl
  const owner = repo?.owner ?? DEFAULT_GITHUB_OWNER
  const name = repo?.repo ?? DEFAULT_GITHUB_REPO
  const tag = isNightly ? 'nightly' : `v${version}`
  return `https://github.com/${owner}/${name}/releases/download/${tag}/${encodeURIComponent(fileUrl)}`
}

export function resolveMacAppBundlePath(execPath: string): string {
  if (execPath.includes('/AppTranslocation/')) {
    throw new Error('应用正在系统隔离目录中运行，请先将 dYm.app 拖入「应用程序」文件夹后再更新')
  }
  const match = execPath.match(/^(.+\.app)\/Contents\/MacOS\/[^/]+$/)
  if (!match) {
    throw new Error(`无法识别当前 .app 安装路径：${execPath}`)
  }
  return match[1]
}

export function assertWritableAppLocation(appBundlePath: string): void {
  const parentDir = dirname(appBundlePath)
  try {
    accessSync(parentDir, constants.W_OK)
    accessSync(appBundlePath, constants.W_OK)
  } catch {
    throw new Error(`当前安装目录（${parentDir}）没有写入权限，请手动下载安装包覆盖更新`)
  }
}

function findExtractedApp(unpackDir: string): string {
  const entries = readdirSync(unpackDir)
  const appDirName = entries.find((name) => name.endsWith('.app'))
  if (!appDirName) {
    throw new Error('更新压缩包内未找到 .app 应用目录')
  }
  const appPath = join(unpackDir, appDirName)
  if (!existsSync(join(appPath, 'Contents', 'MacOS'))) {
    throw new Error('解压后的 .app 结构不完整（缺少 Contents/MacOS）')
  }
  return appPath
}

export interface DownloadMacUpdateOptions {
  info: UpdateInfo
  repo: { owner: string; repo: string } | null
  isNightly: boolean
  onProgress: (percent: number) => void
  execPath?: string
  arch?: string
  tempRoot?: string
  fetchImpl?: FetchLike
  unpackZip?: (zipPath: string, destDir: string) => Promise<void>
  stripQuarantine?: (appPath: string) => Promise<void>
}

async function defaultUnpackZip(zipPath: string, destDir: string): Promise<void> {
  await execFile('ditto', ['-x', '-k', zipPath, destDir])
}

async function defaultStripQuarantine(appPath: string): Promise<void> {
  try {
    await execFile('xattr', ['-dr', 'com.apple.quarantine', appPath])
  } catch {
    // 没有 quarantine 属性时 xattr 会返回非零，忽略即可
  }
}

export async function downloadAndStageMacUpdate(
  options: DownloadMacUpdateOptions
): Promise<StagedMacUpdate> {
  const execPath = options.execPath ?? process.execPath
  const arch = options.arch ?? process.arch
  const tempRoot = options.tempRoot ?? app.getPath('temp')
  const fetchImpl: FetchLike = options.fetchImpl ?? ((url, init) => net.fetch(url, init))
  const unpackZip = options.unpackZip ?? defaultUnpackZip
  const stripQuarantine = options.stripQuarantine ?? defaultStripQuarantine

  const targetAppPath = resolveMacAppBundlePath(execPath)
  assertWritableAppLocation(targetAppPath)

  const zipFile = selectMacZipFile(options.info.files, arch)
  const downloadUrl = resolveMacDownloadUrl(
    zipFile.url,
    options.info.version,
    options.repo,
    options.isNightly
  )

  const stageDir = mkdtempSync(join(tempRoot, 'dym-update-'))
  const zipPath = join(stageDir, 'update.zip')
  const unpackDir = join(stageDir, 'unpacked')

  try {
    options.onProgress(0)
    const response = await fetchImpl(downloadUrl, {
      redirect: 'follow',
      signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)
    })
    if (!response.ok || !response.body) {
      throw new Error(`下载更新包失败（HTTP ${response.status}）`)
    }

    const headerLen = Number(response.headers.get('content-length') || 0)
    const totalBytes = headerLen > 0 ? headerLen : zipFile.size || 0
    const hash = createHash('sha512')
    let receivedBytes = 0
    let lastReported = 0

    const nodeStream = Readable.fromWeb(
      response.body as unknown as import('stream/web').ReadableStream<Uint8Array>
    )
    nodeStream.on('data', (chunk: Buffer) => {
      hash.update(chunk)
      receivedBytes += chunk.length
      if (totalBytes > 0) {
        const pct = Math.min(95, Math.floor((receivedBytes / totalBytes) * 95))
        if (pct > lastReported) {
          lastReported = pct
          options.onProgress(pct)
        }
      }
    })

    await pipeline(nodeStream, createWriteStream(zipPath))

    const actualSha512 = hash.digest('base64')
    if (zipFile.sha512 && actualSha512 !== zipFile.sha512) {
      throw new Error('更新包 SHA-512 校验失败，文件可能已损坏，请重试')
    }

    options.onProgress(98)
    await unpackZip(zipPath, unpackDir)
    const stagedAppPath = findExtractedApp(unpackDir)
    await stripQuarantine(stagedAppPath)

    // 删除原始 zip 节省临时空间
    rmSync(zipPath, { force: true })

    const scriptPath = join(stageDir, 'apply-update.sh')
    writeFileSync(scriptPath, MAC_APPLY_SCRIPT, 'utf8')
    chmodSync(scriptPath, 0o755)

    options.onProgress(100)
    return {
      stageDir,
      stagedAppPath,
      targetAppPath,
      scriptPath,
      info: options.info
    }
  } catch (error) {
    rmSync(stageDir, { recursive: true, force: true })
    throw error
  }
}

export function cleanupStagedMacUpdate(staged: StagedMacUpdate | null): void {
  if (!staged) return
  try {
    rmSync(staged.stageDir, { recursive: true, force: true })
  } catch {
    // 清理临时目录失败不影响主流程
  }
}

export function launchMacUpdateHelper(
  staged: StagedMacUpdate,
  options: { relaunch: boolean; pid?: number }
): void {
  const pid = options.pid ?? process.pid
  const child = spawn(
    '/bin/sh',
    [
      staged.scriptPath,
      String(pid),
      staged.targetAppPath,
      staged.stagedAppPath,
      staged.stageDir,
      options.relaunch ? '1' : '0'
    ],
    {
      detached: true,
      stdio: 'ignore'
    }
  )
  child.unref()
}
