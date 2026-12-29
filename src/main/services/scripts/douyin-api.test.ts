import { beforeEach, describe, expect, it, vi } from 'vitest'

const fetchGuarded = vi.fn()
const fetchProtected = vi.fn()

vi.mock('../douyin/client', () => ({
  fetchUserProfileBySecUid: vi.fn(),
  fetchUserProfileSmart: vi.fn(),
  fetchVideoDetail: vi.fn(),
  getDouyinHandler: vi.fn(),
  parseDouyinUrl: vi.fn()
}))
vi.mock('../douyin/page', () => ({
  fetchGuarded: (...args: unknown[]) => fetchGuarded(...args)
}))
vi.mock('../douyin/protected-api', () => ({
  fetchProtected: (...args: unknown[]) => fetchProtected(...args)
}))

const { createDouyinApi } = await import('./douyin-api')

describe('createDouyinApi.uncollect', () => {
  beforeEach(() => {
    fetchGuarded.mockReset().mockResolvedValue({ status_code: 0 })
    fetchProtected.mockReset()
  })

  it('取消收藏直接走页面上下文 fetchGuarded，不经 fetchProtected 直连', async () => {
    const api = createDouyinApi(
      async () => {},
      () => {}
    )

    await api.uncollect(' 12345 ')

    expect(fetchProtected).not.toHaveBeenCalled()
    expect(fetchGuarded).toHaveBeenCalledWith('/aweme/v1/web/aweme/collect/', {}, 'POST', {
      action: 0,
      aweme_id: '12345',
      aweme_type: 0
    })
  })
})
