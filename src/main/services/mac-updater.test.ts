import { execFileSync } from 'child_process'
import { createHash } from 'crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { UpdateInfo } from 'electron-updater'

vi.mock('electron', () => ({
  app: {
    getPath: () => tmpdir()
  },
  net: {
    fetch: vi.fn()
  }
}))

import {
  downloadAndStageMacUpdate,
  resolveMacAppBundlePath,
  resolveMacDownloadUrl,
  selectMacZipFile
} from './mac-updater'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('mac-updater helpers', () => {
  it('selectMacZipFile 按当前 CPU 架构精准选择 .zip 包', () => {
    const files = [
      { url: 'dYm-3.5.0-arm64-mac.zip', sha512: 'arm-hash', size: 100 },
      { url: 'dym-3.5.0-arm64.dmg', sha512: 'arm-dmg', size: 110 },
      { url: 'dYm-3.5.0-x64-mac.zip', sha512: 'x64-hash', size: 120 },
      { url: 'dym-3.5.0-x64.dmg', sha512: 'x64-dmg', size: 130 }
    ]

    expect(selectMacZipFile(files, 'arm64').url).toBe('dYm-3.5.0-arm64-mac.zip')
    expect(selectMacZipFile(files, 'x64').url).toBe('dYm-3.5.0-x64-mac.zip')
  })

  it('resolveMacDownloadUrl 正确拼接正式版与夜间版下载地址', () => {
    expect(
      resolveMacDownloadUrl('dYm-3.5.0-arm64-mac.zip', '3.5.0', { owner: 'a', repo: 'b' }, false)
    ).toBe('https://github.com/a/b/releases/download/v3.5.0/dYm-3.5.0-arm64-mac.zip')

    expect(
      resolveMacDownloadUrl(
        'dYm-3.5.0-nightly.202612290258-arm64-mac.zip',
        '3.5.0-nightly.202612290258',
        null,
        true
      )
    ).toBe(
      'https://github.com/Everless321/dYm/releases/download/nightly/dYm-3.5.0-nightly.202612290258-arm64-mac.zip'
    )

    expect(resolveMacDownloadUrl('https://cdn.example.com/app.zip', '3.5.0', null, false)).toBe(
      'https://cdn.example.com/app.zip'
    )
  })

  it('resolveMacAppBundlePath 提取 .app 目录并拒绝 AppTranslocation 隔离路径', () => {
    expect(resolveMacAppBundlePath('/Applications/dYm.app/Contents/MacOS/dYm')).toBe(
      '/Applications/dYm.app'
    )
    expect(
      resolveMacAppBundlePath('/Users/test/My Apps/dYm.app/Contents/MacOS/dYm')
    ).toBe('/Users/test/My Apps/dYm.app')
    expect(() =>
      resolveMacAppBundlePath('/private/var/folders/xx/AppTranslocation/ABC/d/dYm.app/Contents/MacOS/dYm')
    ).toThrow(/隔离目录/)
  })
})

describe('downloadAndStageMacUpdate + apply-update.sh', () => {
  it('校验 SHA-512 失败时拒绝解压并清理临时目录', async () => {
    const root = makeTempDir('dym-mac-upd-bad-')
    const targetApp = join(root, 'dYm.app')
    mkdirSync(join(targetApp, 'Contents', 'MacOS'), { recursive: true })
    const fakeExec = join(targetApp, 'Contents', 'MacOS', 'dYm').replaceAll('\\', '/')
    writeFileSync(fakeExec, 'old')

    const info = {
      version: '3.5.1',
      files: [{ url: 'dYm-3.5.1-arm64-mac.zip', sha512: 'wrong-hash', size: 12 }],
      path: 'dYm-3.5.1-arm64-mac.zip',
      sha512: 'wrong-hash',
      releaseDate: '2026-12-29'
    } as UpdateInfo

    const fetchMock = vi.fn(async () => new Response(Buffer.from('corrupt-data'), { status: 200 }))

    await expect(
      downloadAndStageMacUpdate({
        info,
        repo: null,
        isNightly: false,
        onProgress: vi.fn(),
        execPath: fakeExec,
        arch: 'arm64',
        tempRoot: root,
        fetchImpl: fetchMock
      })
    ).rejects.toThrow(/SHA-512/)
  })

  it.skipIf(process.platform !== 'darwin')(
    '在 macOS 上完整跑通：下载 → 验 SHA-512 → ditto 解压 → 脚本原子替换目标 .app',
    async () => {
      const root = makeTempDir('dym-mac-upd-e2e-')
      // 1. 构造旧版 target .app（带空格路径，顺带测引号/参数安全）
      const installDir = join(root, 'My Apps')
      const targetApp = join(installDir, 'dYm.app')
      mkdirSync(join(targetApp, 'Contents', 'MacOS'), { recursive: true })
      const fakeExec = join(targetApp, 'Contents', 'MacOS', 'dYm')
      writeFileSync(fakeExec, 'v3.4.0')

      // 2. 用 ditto 打包一个真实的新版 .zip
      const srcDir = join(root, 'src')
      const newApp = join(srcDir, 'dYm.app')
      mkdirSync(join(newApp, 'Contents', 'MacOS'), { recursive: true })
      writeFileSync(join(newApp, 'Contents', 'MacOS', 'dYm'), 'v3.5.1')
      writeFileSync(join(newApp, 'Contents', 'version.txt'), '3.5.1')
      const zipFile = join(root, 'new.zip')
      execFileSync('ditto', ['-c', '-k', '--keepParent', newApp, zipFile])

      const zipBytes = readFileSync(zipFile)
      const sha512 = createHash('sha512').update(zipBytes).digest('base64')

      const info = {
        version: '3.5.1',
        files: [{ url: 'dYm-3.5.1-arm64-mac.zip', sha512, size: zipBytes.length }],
        path: 'dYm-3.5.1-arm64-mac.zip',
        sha512,
        releaseDate: '2026-12-29'
      } as UpdateInfo

      const progressEvents: number[] = []
      const fetchMock = vi.fn(
        async () =>
          new Response(zipBytes, {
            status: 200,
            headers: { 'content-length': String(zipBytes.length) }
          })
      )

      const staged = await downloadAndStageMacUpdate({
        info,
        repo: null,
        isNightly: false,
        onProgress: (p) => progressEvents.push(p),
        execPath: fakeExec,
        arch: 'arm64',
        tempRoot: root,
        fetchImpl: fetchMock
      })

      expect(progressEvents[0]).toBe(0)
      expect(progressEvents.at(-1)).toBe(100)
      expect(existsSync(staged.stagedAppPath)).toBe(true)
      expect(existsSync(join(staged.stageDir, 'update.zip'))).toBe(false)

      // 3. 用已退出的不存在 PID (999999) + relaunch=0 实跑替换脚本，验证原子替换与清理
      execFileSync('/bin/sh', [
        staged.scriptPath,
        '999999',
        staged.targetAppPath,
        staged.stagedAppPath,
        staged.stageDir,
        '0'
      ])

      expect(readFileSync(join(targetApp, 'Contents', 'MacOS', 'dYm'), 'utf8')).toBe('v3.5.1')
      expect(readFileSync(join(targetApp, 'Contents', 'version.txt'), 'utf8')).toBe('3.5.1')
      expect(existsSync(staged.stageDir)).toBe(false)
    }
  )
})
