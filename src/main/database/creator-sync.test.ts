import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { initDatabase } from './schema'
import { getAllUsers, updateUserSyncStatus } from './users'
import { getAllPosts } from './posts'

let db: DatabaseSync
vi.mock('./connection', () => ({ getDatabase: () => db }))

beforeEach(() => {
  db = new DatabaseSync(':memory:')
  initDatabase()
  db.exec(`
    INSERT INTO users (id, sec_uid, nickname, auto_sync, show_in_home) VALUES
      (1, 'hidden+&', '同名', 0, 0), (2, 'visible', '同名', 1, 1)
  `)
})

afterEach(() => db.close())

describe('创作者同步记录', () => {
  it('升级已有库后保留原记录，重复初始化不覆盖本次同步结果', () => {
    db.exec(`
      ALTER TABLE users DROP COLUMN last_sync_fetched;
      ALTER TABLE users DROP COLUMN last_sync_downloaded;
      ALTER TABLE users DROP COLUMN last_sync_result;
      UPDATE users SET last_sync_at = 123 WHERE id = 1
    `)
    initDatabase()
    const first = (): ReturnType<typeof getAllUsers>[number] | undefined =>
      getAllUsers().find((user) => user.id === 1)
    expect(first()).toMatchObject({
      last_sync_at: 123,
      last_sync_fetched: 0,
      last_sync_downloaded: 0,
      last_sync_result: ''
    })
    updateUserSyncStatus(1, 'idle', 456, { fetched: 8, downloaded: 2, outcome: 'completed' })
    initDatabase()
    expect(first()).toMatchObject({
      auto_sync: 0,
      last_sync_at: 456,
      last_sync_fetched: 8,
      last_sync_downloaded: 2,
      last_sync_result: 'completed'
    })
    updateUserSyncStatus(1, 'error', undefined, { fetched: 1, downloaded: 0, outcome: 'failed' })
    expect(first()).toMatchObject({
      last_sync_at: 456,
      last_sync_fetched: 1,
      last_sync_downloaded: 0,
      last_sync_result: 'failed'
    })
  })

  it('按标识查看隐藏作者全部作品，不混入同名作者或改变默认可见性', () => {
    db.exec(`
      INSERT INTO posts (user_id, sec_uid, aweme_id) VALUES
        (1, 'hidden+&', 'a'), (1, 'hidden+&', 'b'), (2, 'visible', 'c')
    `)
    const filters = { secUid: 'hidden+&' }
    const result = getAllPosts(1, 1, filters)
    expect(result.total).toBe(2)
    expect(result.posts.map((p) => p.user_id)).toEqual([1])
    expect(getAllPosts(2, 1, filters).posts.map((p) => p.user_id)).toEqual([1])
    expect(getAllPosts().posts.map((p) => p.user_id)).toEqual([2])
  })
})
