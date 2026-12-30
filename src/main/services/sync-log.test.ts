import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

const mockState = vi.hoisted(() => ({
  userData: '',
  sent: [] as { channel: string; payload: unknown }[],
  throwBroadcast: false,
  appHandlers: new Map<string, () => void>()
}))

const fsGate = vi.hoisted(() => ({
  blockRename: false,
  enteredRename: null as (() => void) | null,
  releaseRename: null as (() => void) | null
}))

vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs/promises')>()
  return {
    ...actual,
    rename: async (from: string, to: string): Promise<void> => {
      if (fsGate.blockRename) {
        fsGate.blockRename = false
        await new Promise<void>((resolve) => {
          fsGate.releaseRename = resolve
          fsGate.enteredRename?.()
        })
      }
      return actual.rename(from, to)
    }
  }
})

vi.mock('electron', () => ({
  app: {
    getPath: () => mockState.userData,
    on: (event: string, handler: () => void) => {
      mockState.appHandlers.set(event, handler)
    },
    once: (event: string, handler: () => void) => {
      mockState.appHandlers.set(event, handler)
    }
  },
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
  ACTIVITY_LOG_FILE_NAME,
  LEGACY_SYNC_LOG_FILE_NAME,
  MAX_SYNC_LOGS,
  clearSchedulerLogs,
  emitSyncLog,
  flushSyncLogs,
  flushSyncLogsNow,
  getSchedulerLogs,
  getSyncLogs,
  resetSyncLogStoreForTests,
  sanitizeSyncLogText
} from './sync-log'

let tempDir = ''

const activityLogPath = (): string => join(tempDir, 'logs', ACTIVITY_LOG_FILE_NAME)
const legacyLogPath = (): string => join(tempDir, LEGACY_SYNC_LOG_FILE_NAME)
const readDisk = (): { id: string; message: string }[] =>
  JSON.parse(readFileSync(activityLogPath(), 'utf8'))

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

describe('统一日志源：调度日志与任务日志共享', () => {
  it('scheduler:getLogs 视图读取同一权威源并按最新在前映射', () => {
    emitSyncLog({
      scope: 'user',
      level: 'info',
      stage: 'sync-start',
      userId: 7,
      userNickname: '作者七',
      message: '同步开始'
    })
    emitSyncLog({
      scope: 'task',
      level: 'success',
      stage: 'task-done',
      taskId: 3,
      taskName: '任务A',
      message: '任务完成'
    })
    emitSyncLog({
      scope: 'system',
      level: 'warn',
      stage: 'scheduler',
      targetName: '脚本A',
      message: '脚本失败'
    })

    const schedulerView = getSchedulerLogs()
    expect(schedulerView.map((log) => log.message)).toEqual(['脚本失败', '任务完成', '同步开始'])
    expect(schedulerView[0]).toMatchObject({ type: 'system', level: 'warn', targetName: '脚本A' })
    expect(schedulerView[1]).toMatchObject({ type: 'task', level: 'info', targetName: '任务A' })
    expect(schedulerView[2]).toMatchObject({ type: 'user', level: 'info', targetName: '作者七' })
    expect(schedulerView.every((log) => typeof log.id === 'string' && log.id.length > 0)).toBe(true)
    // 任务页用的 getSyncLogs 读到同一批记录（时间升序）
    expect(getSyncLogs().map((log) => log.message)).toEqual(['同步开始', '任务完成', '脚本失败'])
    expect(getSyncLogs({ scope: 'system' }).map((log) => log.message)).toEqual(['脚本失败'])
  })

  it('每条日志只广播一次到各页面各自的通道，不重复投递', () => {
    const entry = emitSyncLog({
      scope: 'task',
      level: 'info',
      stage: 'task-start',
      taskId: 1,
      taskName: '任务一',
      message: '开始'
    })
    const channels = mockState.sent.map((item) => item.channel)
    expect(channels).toEqual(['syncLog:new', 'scheduler:log'])
    expect(mockState.sent[0].payload).toMatchObject({ id: entry.id, message: '开始' })
    expect(mockState.sent[1].payload).toMatchObject({
      id: entry.id,
      type: 'task',
      level: 'info',
      targetName: '任务一',
      message: '开始'
    })
  })

  it('clearSchedulerLogs 清空共享源与调度视图并广播清空后的持久化结果', async () => {
    emitSyncLog({ scope: 'task', level: 'info', stage: 'task-start', message: 't1' })
    emitSyncLog({ scope: 'system', level: 'warn', stage: 'scheduler', message: 's1' })
    clearSchedulerLogs()
    expect(getSchedulerLogs()).toEqual([])
    expect(getSyncLogs()).toEqual([])
    await flushSyncLogs()
    expect(readDisk()).toEqual([])
  })
})

describe('emitSyncLog / getSyncLogs 持久化', () => {
  it('写入条目会广播并持久化，重启后可读取', async () => {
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
    expect(mockState.sent.map((item) => item.channel)).toEqual(['syncLog:new', 'scheduler:log'])
    expect(getSyncLogs()).toHaveLength(1)
    expect(getSyncLogs()[0].counts).toEqual({ success: 3, failed: 0, skipped: 1 })
    expect(existsSync(activityLogPath())).toBe(false)
    expect(existsSync(legacyLogPath())).toBe(false)

    await flushSyncLogs()
    expect(existsSync(activityLogPath())).toBe(true)
    expect(existsSync(legacyLogPath())).toBe(false)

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

  it('超过上限只保留最近 500 条，内存与磁盘一致', async () => {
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
    await flushSyncLogs()
    const onDisk = JSON.parse(readFileSync(activityLogPath(), 'utf8'))
    expect(onDisk).toHaveLength(MAX_SYNC_LOGS)
    expect(onDisk[0].message).toBe('日志 20')
    expect(onDisk[onDisk.length - 1].message).toBe('日志 519')

    resetSyncLogStoreForTests()
    const reloaded = getSyncLogs()
    expect(reloaded[0].message).toBe('日志 20')
    expect(reloaded[reloaded.length - 1].message).toBe('日志 519')
  })

  it('写入时清洗敏感内容并规范化计数（含 targetName）', () => {
    const entry = emitSyncLog({
      scope: 'task',
      level: 'error',
      stage: 'task-failed',
      taskName: '任务 cookie=leak',
      targetName: '目标 token=leak',
      message: '任务失败: cookie=secret123 https://x.com/a?token=q C:\\Users\\me\\a',
      counts: { success: 2.7, failed: -1, skipped: Number.NaN, fetched: 5 }
    })
    expect(entry.message).not.toContain('secret123')
    expect(entry.message).not.toContain('token=q')
    expect(entry.message).not.toContain('me\\a')
    expect(entry.taskName).not.toContain('leak')
    expect(entry.targetName).not.toContain('leak')
    expect(entry.counts).toEqual({ success: 2, fetched: 5 })
    expect(getSchedulerLogs()[0].targetName).not.toContain('leak')
  })

  it('日志文件损坏时按空日志处理，不抛异常，也不回灌旧文件', () => {
    writeFileSync(
      legacyLogPath(),
      JSON.stringify([{ id: 'old', timestamp: 1, scope: 'system', level: 'info', stage: 'x', message: '旧' }]),
      'utf8'
    )
    mkdirSync(join(tempDir, 'logs'), { recursive: true })
    writeFileSync(activityLogPath(), '{broken', 'utf8')
    expect(() => getSyncLogs()).not.toThrow()
    expect(getSyncLogs()).toEqual([])
  })

  it('广播失败不影响日志落盘', async () => {
    mockState.throwBroadcast = true
    expect(() =>
      emitSyncLog({ scope: 'task', level: 'info', stage: 'task-start', message: '仍然落盘' })
    ).not.toThrow()
    await flushSyncLogs()
    resetSyncLogStoreForTests()
    expect(getSyncLogs().map((log) => log.message)).toEqual(['仍然落盘'])
  })
})

describe('批量异步刷盘与退出收尾', () => {
  it('emit 不逐条同步写盘，批量 flush 一次写入最新快照', async () => {
    for (let i = 0; i < 5; i += 1) {
      emitSyncLog({ scope: 'task', level: 'info', stage: 'task-download', message: `批量 ${i}` })
    }
    expect(existsSync(activityLogPath())).toBe(false)
    await flushSyncLogs()
    const onDisk = readDisk()
    expect(onDisk.map((item) => item.message)).toEqual([
      '批量 0',
      '批量 1',
      '批量 2',
      '批量 3',
      '批量 4'
    ])
  })

  it('退出时同步收尾，迟到的旧异步写不会覆盖最终快照', async () => {
    emitSyncLog({ scope: 'task', level: 'info', stage: 'task-start', message: '旧' })
    expect(mockState.appHandlers.get('will-quit')).toBeTypeOf('function')
    const inFlight = flushSyncLogs()
    emitSyncLog({ scope: 'task', level: 'info', stage: 'task-start', message: '新' })
    mockState.appHandlers.get('will-quit')?.()
    await inFlight
    const onDisk = readDisk()
    expect(onDisk.map((item) => item.message)).toEqual(['旧', '新'])
  })

  it('退出收尾后迟到的旧异步 rename 不会覆盖最终快照', async () => {
    emitSyncLog({ scope: 'task', level: 'info', stage: 'task-start', message: '旧快照' })
    fsGate.blockRename = true
    const entered = new Promise<void>((resolve) => {
      fsGate.enteredRename = resolve
    })
    const inFlight = flushSyncLogs()
    await entered
    // 旧快照已写入临时文件、停在 rename 前；此时退出收尾写入最新快照
    emitSyncLog({ scope: 'task', level: 'info', stage: 'task-start', message: '新快照' })
    mockState.appHandlers.get('will-quit')?.()
    expect(readDisk().map((item) => item.message)).toEqual(['旧快照', '新快照'])
    // 放行旧的异步写盘：它必须被识别为过期并让最终快照落盘
    fsGate.releaseRename?.()
    await inFlight
    expect(readDisk().map((item) => item.message)).toEqual(['旧快照', '新快照'])
  })

  it('flushSyncLogsNow 可同步收尾当前快照', () => {
    emitSyncLog({ scope: 'system', level: 'info', stage: 'scheduler', message: '收尾' })
    flushSyncLogsNow()
    expect(readDisk().map((item) => item.message)).toEqual(['收尾'])
  })
})

describe('旧 sync-logs.json 兼容迁移', () => {
  it('首次读取迁移到统一文件，清空重启后不重复导入旧记录', async () => {
    writeFileSync(
      legacyLogPath(),
      JSON.stringify([
        {
          id: 'old-1',
          timestamp: 100,
          scope: 'task',
          level: 'info',
          stage: 'task-start',
          taskId: 1,
          message: '旧日志'
        }
      ]),
      'utf8'
    )
    expect(getSyncLogs().map((log) => log.message)).toEqual(['旧日志'])
    expect(getSchedulerLogs().map((log) => log.message)).toEqual(['旧日志'])
    expect(existsSync(activityLogPath())).toBe(true)
    expect(readDisk().map((log) => log.message)).toEqual(['旧日志'])

    clearSchedulerLogs()
    await flushSyncLogs()
    expect(getSyncLogs()).toEqual([])
    expect(readDisk()).toEqual([])

    // 模拟重启：旧文件仍在，但统一文件已经存在，不再回灌旧记录
    resetSyncLogStoreForTests()
    expect(getSyncLogs()).toEqual([])
    expect(getSchedulerLogs()).toEqual([])
  })
})