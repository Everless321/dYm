import { ipcMain } from 'electron'
import { getBatchState, startBatch, stopBatch } from '../services/download/batch-sync'
import { join } from 'path'
import { existsSync } from 'fs'
import { rm } from 'fs/promises'
import {
  getAllUsers,
  getPostsByUserIdAll,
  deleteUser,
  setUserShowInHome,
  updateUserSettings,
  batchUpdateUserSettings,
  type UpdateUserSettingsInput
} from '../database'
import { fetchUserProfile, parseDouyinUrl, getSecUserId } from '../services/douyin/client'
import { clearDouyinRisk, getDouyinRiskStatus } from '../services/douyin/risk-alert'
import { addUserByUrl } from '../services/users/add'
import { refreshUserProfile, getBatchRefreshDelay, sleep } from '../services/users/refresh'
import { getDownloadPath } from '../services/media'
import { stopUserSync, isUserSyncing } from '../services/download/syncer'
import { getLiveOutputPath, stopLiveRecordingAndWait } from '../services/live/recorder'
import { deleteCloudCopy } from '../services/storage/lifecycle'

/** 手动强制全量只认显式 true；省略/false 一律走默认增量 */
function readFullSync(options: unknown): boolean {
  return (
    typeof options === 'object' &&
    options !== null &&
    (options as { fullSync?: unknown }).fullSync === true
  )
}

export function registerUserIpc(): void {
  // Douyin IPC handlers
  ipcMain.handle('douyin:getUserProfile', (_event, url: string) => fetchUserProfile(url))
  ipcMain.handle('douyin:getSecUserId', (_event, url: string) => getSecUserId(url))
  ipcMain.handle('douyin:parseUrl', (_event, url: string) => parseDouyinUrl(url))
  ipcMain.handle('douyin:getRiskStatus', () => getDouyinRiskStatus())
  ipcMain.handle('douyin:clearRiskStatus', () => clearDouyinRisk())

  ipcMain.handle('sync:startBatch', (_event, ids: unknown, options?: unknown) =>
    startBatch(ids, { fullSync: readFullSync(options) })
  )
  ipcMain.handle('sync:stopBatch', (_event, batchId: unknown) => stopBatch(batchId))
  ipcMain.handle('sync:getBatchState', () => getBatchState())

  // User IPC handlers
  ipcMain.handle('user:getAll', () => getAllUsers())
  ipcMain.handle('user:add', (_event, url: string, options?: unknown) => addUserByUrl(url, options))
  ipcMain.handle('user:delete', async (_event, id: number, deleteFiles?: boolean) => {
    // 先停掉进行中的同步 / 录制，再删库；否则同步线程会继续往已不存在的用户下写作品
    if (isUserSyncing(id)) stopUserSync(id)
    await stopLiveRecordingAndWait(id)
    // 删库会级联删掉作品记录，启动时对象记录也会被清掉，之后云端副本就再也找不到了，必须先删
    if (deleteFiles) {
      for (const post of getPostsByUserIdAll(id)) await deleteCloudCopy(post.aweme_id)
    }
    const result = deleteUser(id)
    if (deleteFiles && result) {
      // 作品目录与直播录像目录都删；异步 rm 避免几千个目录把主线程冻住
      const dirs = [
        join(getDownloadPath(), result.sec_uid),
        join(getLiveOutputPath(), result.sec_uid)
      ]
      for (const dir of dirs) {
        if (!existsSync(dir)) continue
        try {
          await rm(dir, { recursive: true, force: true })
          console.log(`[User:delete] Removed files: ${dir}`)
        } catch (error) {
          console.error(`[User:delete] 删除目录失败 ${dir}:`, error)
        }
      }
    }
    return result
  })
  ipcMain.handle('user:setShowInHome', (_event, id: number, show: boolean) =>
    setUserShowInHome(id, show)
  )
  ipcMain.handle('user:updateSettings', (_event, id: number, input: UpdateUserSettingsInput) =>
    updateUserSettings(id, input)
  )
  ipcMain.handle(
    'user:batchUpdateSettings',
    (_event, ids: number[], input: Omit<UpdateUserSettingsInput, 'remark'>) =>
      batchUpdateUserSettings(ids, input)
  )
  ipcMain.handle('user:refresh', async (_event, id: number) => {
    const outcome = await refreshUserProfile(id)
    if (outcome.status === 'failed') {
      throw new Error(outcome.error || '获取用户信息失败')
    }
    return outcome.user
  })
  ipcMain.handle(
    'user:batchRefresh',
    async (_event, users: { id: number; homepage_url: string; nickname: string }[]) => {
      const results: { success: number; failed: number; details: string[] } = {
        success: 0,
        failed: 0,
        details: []
      }

      for (let i = 0; i < users.length; i++) {
        const u = users[i]
        const outcome = await refreshUserProfile(u.id)
        if (outcome.status === 'success') {
          results.success++
          results.details.push(`✅ ${outcome.user?.nickname || u.nickname}`)
        } else if (outcome.status === 'degraded') {
          // 疑似封号/冻结：已保留原昵称与头像
          results.success++
          results.details.push(`⚠️ ${u.nickname}: 疑似封号/冻结，已保留原名称与头像`)
        } else {
          results.failed++
          results.details.push(`❌ ${u.nickname}: ${outcome.error || '获取失败'}`)
        }
        // 限速：串行 + 随机间隔，规避风控（最后一个不再等待）
        if (i < users.length - 1) {
          await sleep(getBatchRefreshDelay())
        }
      }

      return results
    }
  )
}
