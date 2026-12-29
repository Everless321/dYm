import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

const mockState = vi.hoisted(() => ({
  userData: '',
  sent: [] as { channel: string; payload: unknown }[],
  throwBroadcast: false
}))

vi.mock('electron', () => ({
  app: { getPath: () => mockState.userData },
  BrowserWindow: {
    getAllWindows: () => [
      {
        isDestroyed: () => false,
        webContents: {
          send: (channel: string, payload: unknown) => {
            if (mockState.throwBroadcast) throw new Error('窗口已关闭')
            mockState.sent.push({ channel, payload })
          }
        }
      }
    ]
  }
}))

import {
  MAX_SYNC_LOGS,
  emitSyncLog,
  getSyncLogs,
  resetSyncLogStoreForTests,
  sanitizeSyncLogText
} from './sync-log'

let tempDir = ''

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'dym-sync-log-'))
  mockState.userData = tempDir
  mockState.sent = []
  mockState.throwBroadcast = false
  resetSyncLogStoreForTests()
})

afterEach(() => {
  resetSyncLogStoreForTests()
  rmSync(tempDir, { recursive: true, force: true })
})

describe('sanitizeSyncLogText', () => {
  it('隐去 cookie/token、URL 参数、长密钥与绝对路径', () => {
    const raw =
      '失败 cookie=abc123 token: xyz789 https://example.com/a?token=1&x=2 C:\\Users\\me\\secret.txt /Users/me/secret.txt 密钥 ' +
      'a'.repeat(40)
    const text = sanitizeSyncLogText(raw)
    expect(text).not.toContain('abc123')
    expect(text).not.toContain('xyz789')
    expect(text).not.toContain('token=1')
    expect(text).not.toContain('secret.txt')
    expect(text).not.toContain('a'.repeat(40))
    expect(text).toContain('[已隐藏]')
    expect(text).toContain('[路径已隐藏]')
  })

  it('超长消息被截断', () => {
    const text = sanitizeSyncLogText('长'.repeat(1000))
    expect(text.length).toBe(401)
    expect(text.endsWith('…')).toBe(true)
  })
})

describe('emitSyncLog / getSyncLogs', () => {
  it('写入条目会广播并持久化，重启后可读取', () => {
    const entry = emitSyncLog({
      scope: 'task',
      level: 'success',
      stage: 'task-done',
      message: '任务完成：成功 3 个，失败 0 个',
      taskId: 12,
      taskName: '作者A 任务',
      userNickname: '作者A',
      source: 'manual',
      counts: { success: 3, failed: 0, skipped: 1 }
    })
    expect(entry.id).toBeTruthy()
    expect(mockState.sent).toHaveLength(1)
    expect(mockState.sent[0].channel).toBe('syncLog:new')
    expect(getSyncLogs()).toHaveLength(1)
    expect(getSyncLogs()[0].counts).toEqual({ success: 3, failed: 0, skipped: 1 })

    resetSyncLogStoreForTests()
    const reloaded = getSyncLogs()
    expect(reloaded).toHaveLength(1)
    expect(reloaded[0].message).toBe('任务完成：成功 3 个，失败 0 个')
    expect(reloaded[0].taskName).toBe('作者A 任务')
  })

  it('按任务 / 作者 / 范围筛选并支持 limit', () => {
    emitSyncLog({
      scope: 'task',
      level: 'info',
      stage: 'task-start',
      taskId: 1,
      taskName: '任务一',
      message: 't1'
    })
    emitSyncLog({
      scope: 'task',
      level: 'info',
      stage: 'task-start',
      taskId: 2,
      taskName: '任务二',
      message: 't2'
    })
    emitSyncLog({
      scope: 'user',
      level: 'info',
      stage: 'sync-start',
      userId: 7,
      userNickname: '作者七',
      message: 'u7'
    })
    emitSyncLog({ scope: 'system', level: 'info', stage: 'boot', message: 's' })

    expect(getSyncLogs({ taskId: 1 }).map((log) => log.message)).toEqual(['t1'])
    expect(getSyncLogs({ scope: 'user' }).map((log) => log.message)).toEqual(['u7'])
    expect(getSyncLogs({ userId: 7 }).map((log) => log.message)).toEqual(['u7'])
    expect(getSyncLogs({ limit: 2 }).map((log) => log.message)).toEqual(['u7', 's'])
  })

  it('超过上限只保留最近 500 条，内存与磁盘一致', () => {
    for (let i = 0; i < 520; i += 1) {
      emitSyncLog({
        scope: 'task',
        level: 'info',
        stage: 'task-download',
        taskId: 3,
        message: `日志 ${i}`
      })
    }
    expect(getSyncLogs()).toHaveLength(MAX_SYNC_LOGS)
    const onDisk = JSON.parse(readFileSync(join(tempDir, 'sync-logs.json'), 'utf8'))
    expect(onDisk).toHaveLength(MAX_SYNC_LOGS)
    expect(onDisk[0].message).toBe('日志 20')
    expect(onDisk[onDisk.length - 1].message).toBe('日志 519')

    resetSyncLogStoreForTests()
    const reloaded = getSyncLogs()
    expect(reloaded[0].message).toBe('日志 20')
    expect(reloaded[reloaded.length - 1].message).toBe('日志 519')
  })

  it('写入时清洗敏感内容并规范化计数', () => {
    const entry = emitSyncLog({
      scope: 'task',
      level: 'error',
      stage: 'task-failed',
      taskName: '任务 cookie=leak',
      message: '任务失败: cookie=secret123 https://x.com/a?token=q C:\\Users\\me\\a',
      counts: { success: 2.7, failed: -1, skipped: Number.NaN, fetched: 5 }
    })
    expect(entry.message).not.toContain('secret123')
    expect(entry.message).not.toContain('token=q')
    expect(entry.message).not.toContain('me\\a')
    expect(entry.taskName).not.toContain('leak')
    expect(entry.counts).toEqual({ success: 2, fetched: 5 })
  })

  it('日志文件损坏时按空日志处理，不抛异常', () => {
    writeFileSync(join(tempDir, 'sync-logs.json'), '{broken', 'utf8')
    expect(() => getSyncLogs()).not.toThrow()
    expect(getSyncLogs()).toEqual([])
  })

  it('广播失败不影响日志落盘', () => {
    mockState.throwBroadcast = true
    expect(() =>
      emitSyncLog({ scope: 'task', level: 'info', stage: 'task-start', message: '仍然落盘' })
    ).not.toThrow()
    resetSyncLogStoreForTests()
    expect(getSyncLogs().map((log) => log.message)).toEqual(['仍然落盘'])
  })
})
