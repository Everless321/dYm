import { Page, PageBody } from '@/components/layout/Page'
import { PageHeader } from '@/components/layout/PageHeader'
import { useState, useEffect, useCallback, useMemo, useRef } from 'react'
import { useSearchParams } from 'react-router-dom'
import { toast } from 'sonner'
import {
  Plus,
  RefreshCw,
  Trash2,
  Loader2,
  User,
  RotateCcw,
  ChevronLeft,
  ChevronRight,
  Pencil,
  Settings2,
  Download,
  X,
  Play,
  Square,
  Clock,
  ExternalLink,
  Search,
  SlidersHorizontal
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'
import { Label } from '@/components/ui/label'
import { Checkbox } from '@/components/ui/checkbox'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog'
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar'
import { CreatorDetailPanel } from '@/pages/creators/CreatorDetailPanel'
import { getAvatarUrl } from '@/lib/utils'
import { SYNC_CRON_PRESETS } from '@/lib/sync-presets'
import { Badge } from '@/components/ui/badge'
import { formatCompactNumber } from '@/lib/format'
import {
  CREATOR_PLATFORM_LABEL,
  defaultBilibiliCreatorSettings,
  detectCreatorPlatform,
  extractCreatorLink,
  KUAISHOU_RISK_NOTICE,
  normalizeCreatorPlatform,
  parseBilibiliCreatorSettings,
  type CreatorPlatform
} from '@shared/platforms'
import { CreatorSettingsFields, type CreatorFormState } from './CreatorSettingsFields'
import {
  canStopBatch,
  clearStoppingForState,
  isStoppingBatch,
  stopOutcomeMessage
} from './batch-stop'

// 同步计划常用预设见 @/lib/sync-presets（独立文件避免 fast-refresh 限制）

function CronPresetRow({
  value,
  disabled,
  onPick
}: {
  value: string
  disabled?: boolean
  onPick: (cron: string) => void
}): React.JSX.Element {
  return (
    <div className="flex flex-wrap gap-1.5">
      {SYNC_CRON_PRESETS.map((preset) => {
        const active = value.trim() === preset.value
        return (
          <button
            key={preset.value}
            type="button"
            disabled={disabled}
            onClick={() => onPick(preset.value)}
            title={preset.value}
            className={`h-7 px-2.5 rounded-md border text-xs transition-colors disabled:opacity-40 disabled:cursor-not-allowed ${
              active
                ? 'border-[#0A84FF] bg-[#E8F0FE] text-[#0A84FF]'
                : 'border-[#E5E5E7] bg-white text-[#6E6E73] hover:bg-[#F2F2F4]'
            }`}
          >
            {preset.label}
          </button>
        )
      })}
    </div>
  )
}

type SortOption = 'default' | 'undownloaded' | 'total'
type ShowInHomeFilter = 'all' | 'yes' | 'no'
type AutoSyncFilter = 'all' | 'yes' | 'no'
type DownloadStatusFilter = 'all' | 'completed' | 'partial' | 'none'
type PlatformFilter = 'all' | CreatorPlatform

function blankCreatorForm(): CreatorFormState {
  return {
    remark: '',
    max_download_count: 0,
    show_in_home: true,
    auto_sync: false,
    sync_cron: '',
    live_record: false,
    live_check_cron: '',
    bilibili: defaultBilibiliCreatorSettings()
  }
}

const syncDate = new Intl.DateTimeFormat('sv-SE', {
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false
})

function SyncSummary({
  user,
  running,
  progress
}: {
  user: DbUser
  running: boolean
  progress?: SyncProgress
}): React.JSX.Element {
  const result = running ? '' : user.last_sync_result
  const label = running ? '同步中' : result === 'failed' ? '失败' : result === 'cancelled' ? '已取消' : '已完成'
  const color = running ? 'text-[#0A84FF]' : result === 'failed' ? 'text-red-600' : 'text-[#6E6E73]'
  const fetched = running ? (progress?.fetchedCount ?? 0) : user.last_sync_fetched
  const added = running ? (progress?.downloadedCount ?? 0) : user.last_sync_downloaded
  return (
    <div className="w-44 min-w-0 text-left text-xs tabular-nums">
      <div className="truncate text-[#6E6E73]">
        {user.last_sync_at ? syncDate.format(user.last_sync_at * 1000) : '从未同步'}
      </div>
      <div className={`mt-1 leading-4 ${color}`}>
        {running || result ? (
          `${label} · 已获取 ${fetched} · 新增 ${added}`
        ) : (
          '—'
        )}
      </div>
    </div>
  )
}

export default function UsersPage() {
  const [searchParams, setSearchParams] = useSearchParams()
  const draftLink = searchParams.get('draft') || ''
  const skipClipboard = useRef(false)
  const [users, setUsers] = useState<DbUser[]>([])
  const [open, setOpen] = useState(false)
  const [url, setUrl] = useState('')
  const [loading, setLoading] = useState(false)
  const [refreshingId, setRefreshingId] = useState<number | null>(null)
  const [batchRefreshing, setBatchRefreshing] = useState(false)
  const [searchTerm, setSearchTerm] = useState('')
  const [currentPage, setCurrentPage] = useState(1)
  const [pageSize, setPageSize] = useState(10)
  const [sortBy, setSortBy] = useState<SortOption>('default')
  const [showInHomeFilter, setShowInHomeFilter] = useState<ShowInHomeFilter>('all')
  const [autoSyncFilter, setAutoSyncFilter] = useState<AutoSyncFilter>('all')
  const [downloadStatusFilter, setDownloadStatusFilter] = useState<DownloadStatusFilter>('all')
  const [platformFilter, setPlatformFilter] = useState<PlatformFilter>('all')
  const [addForm, setAddForm] = useState<CreatorFormState>(blankCreatorForm)
  const [, setClipboardStatus] = useState<{
    detected: boolean
    type: 'user' | 'video' | 'unknown' | null
    url: string
  }>({ detected: false, type: null, url: '' })

  const [editingUser, setEditingUser] = useState<DbUser | null>(null)
  const [editForm, setEditForm] = useState({
    remark: '',
    max_download_count: 0,
    show_in_home: true,
    auto_sync: false,
    sync_cron: '',
    live_record: false,
    live_check_cron: '',
    bilibili: defaultBilibiliCreatorSettings()
  })
  const [editLoading, setEditLoading] = useState(false)
  const [cronValid, setCronValid] = useState(true)
  const [liveCronValid, setLiveCronValid] = useState(true)

  const [selectedIds, setSelectedIds] = useState<Set<number>>(new Set())
  const [batchEditOpen, setBatchEditOpen] = useState(false)
  const [batchForm, setBatchForm] = useState({
    max_download_count: 0,
    show_in_home: true,
    auto_sync: false,
    sync_cron: ''
  })
  const [batchEnabled, setBatchEnabled] = useState({
    max_download_count: false,
    show_in_home: false,
    auto_sync: false,
    sync_cron: false
  })
  const [batchLoading, setBatchLoading] = useState(false)
  const [batchCronValid, setBatchCronValid] = useState(true)

  const [syncingUserIds, setSyncingUserIds] = useState<Set<number>>(new Set())
  const [syncProgressMap, setSyncProgressMap] = useState<Map<number, SyncProgress>>(new Map())

  const [deleteConfirm, setDeleteConfirm] = useState<{ id: number; nickname: string } | null>(null)
  const [detailUser, setDetailUser] = useState<DbUser | null>(null)
  const [deleteFiles, setDeleteFiles] = useState(false)
  const [deleteLoading, setDeleteLoading] = useState(false)

  useEffect(() => {
    const secUid = searchParams.get('user')
    if (!secUid) return
    const target = users.find((user) => user.sec_uid === secUid)
    if (target) setDetailUser(target)
  }, [users, searchParams])

  useEffect(() => {
    loadUsers()
    window.api.sync
      .getAllSyncing()
      .then((ids) => setSyncingUserIds(new Set(ids)))
      .catch((error) => {
        console.error('[UsersPage] 获取同步状态失败:', error)
      })
  }, [])

  useEffect(() => {
    const unsubscribe = window.api.sync.onProgress((progress) => {
      const uid = progress.userId
      if (
        progress.status === 'completed' ||
        progress.status === 'failed' ||
        progress.status === 'stopped'
      ) {
        setSyncingUserIds((prev) => {
          const next = new Set(prev)
          next.delete(uid)
          return next
        })
        setSyncProgressMap((prev) => {
          const next = new Map(prev)
          next.delete(uid)
          return next
        })
        loadUsers()
      } else {
        // 定时任务触发的同步不会经过 handleStartSync，这里补上 syncing 标记
        setSyncingUserIds((prev) => (prev.has(uid) ? prev : new Set(prev).add(uid)))
        setSyncProgressMap((prev) => new Map(prev).set(uid, progress))
      }
    })
    return unsubscribe
  }, [])

  const filteredUsers = useMemo(() => {
    let result = users

    // 文本搜索
    if (searchTerm.trim()) {
      const term = searchTerm.toLowerCase()
      result = result.filter(
        (u) =>
          u.nickname?.toLowerCase().includes(term) ||
          u.unique_id?.toLowerCase().includes(term) ||
          u.short_id?.toLowerCase().includes(term)
      )
    }

    // 首页显示筛选
    if (showInHomeFilter !== 'all') {
      result = result.filter((u) =>
        showInHomeFilter === 'yes' ? !!u.show_in_home : !u.show_in_home
      )
    }

    // 自动同步筛选
    if (autoSyncFilter !== 'all') {
      result = result.filter((u) => (autoSyncFilter === 'yes' ? !!u.auto_sync : !u.auto_sync))
    }

    if (platformFilter !== 'all') {
      result = result.filter((user) => normalizeCreatorPlatform(user.platform) === platformFilter)
    }

    // 下载状态筛选
    if (downloadStatusFilter !== 'all') {
      result = result.filter((u) => {
        const downloaded = u.downloaded_count
        const total = u.aweme_count
        if (downloadStatusFilter === 'completed') {
          return total > 0 && downloaded >= total
        } else if (downloadStatusFilter === 'partial') {
          return downloaded > 0 && downloaded < total
        } else {
          return downloaded === 0
        }
      })
    }

    // 排序
    if (sortBy === 'undownloaded') {
      result = [...result].sort((a, b) => {
        const aUndownloaded = a.aweme_count - a.downloaded_count
        const bUndownloaded = b.aweme_count - b.downloaded_count
        return bUndownloaded - aUndownloaded
      })
    } else if (sortBy === 'total') {
      result = [...result].sort((a, b) => b.aweme_count - a.aweme_count)
    }

    return result
  }, [
    users,
    searchTerm,
    sortBy,
    showInHomeFilter,
    autoSyncFilter,
    downloadStatusFilter,
    platformFilter
  ])

  const [batchState, setBatchState] = useState<BatchSyncProgress | null>(null)
  const [requestingBatch, setRequestingBatch] = useState(false)
  const [stoppingBatchId, setStoppingBatchId] = useState<string | null>(null)
  const batchBusy = requestingBatch || batchState?.status === 'running'
  const stopBatchVisible = batchState?.status === 'running' && !!batchState.batchId
  const stopBatchPending = isStoppingBatch(batchState, stoppingBatchId)
  const hasFilter =
    !!searchTerm.trim() ||
    [showInHomeFilter, autoSyncFilter, platformFilter, downloadStatusFilter].some(
      (value) => value !== 'all'
    )

  useEffect(() => {
    let current = true
    let received = false
    const off = window.api.sync.onBatchProgress((state) => {
      received = true
      setBatchState(state)
      setStoppingBatchId((prev) => clearStoppingForState(state, prev))
      if (state.status === 'completed' || state.status === 'stopped') void loadUsers()
    })
    void window.api.sync
      .getBatchState()
      .then((state) => {
        if (current && !received) {
          setBatchState(state)
          setStoppingBatchId((prev) => clearStoppingForState(state, prev))
        }
      })
      .catch(() => {
        if (current) toast.error('未能读取批量同步进度')
      })
    return () => {
      current = false
      off()
    }
  }, [])

  const syncMatching = async (fullSync = false): Promise<void> => {
    if (batchBusy || !filteredUsers.length) return
    setRequestingBatch(true)
    try {
      const result = await window.api.sync.startBatch(
        filteredUsers.map((user) => user.id),
        { fullSync }
      )
      if (!result.started) toast.info(result.reason || '批量同步未启动')
    } catch (error) {
      toast.error(`批量同步未启动：${(error as Error).message}`)
    } finally {
      setRequestingBatch(false)
    }
  }

  const handleStopBatch = async (): Promise<void> => {
    if (!batchState || !canStopBatch(batchState, stoppingBatchId)) return
    const targetId = batchState.batchId as string
    setStoppingBatchId(targetId)
    let keepStopping = false
    try {
      const result = await window.api.sync.stopBatch(targetId)
      keepStopping = result.stopped === true
      const message = stopOutcomeMessage(result)
      if (message) {
        toast.info(message)
        try {
          // 旧批次的停止回执可能晚于新批次启动，以后端最新状态为准，避免把新批次显示成停止中。
          const latest = await window.api.sync.getBatchState()
          setBatchState(latest)
          setStoppingBatchId((prev) => clearStoppingForState(latest, prev))
        } catch {
          // 读取失败时保留现有状态，不主动影响当前批次。
        }
      }
    } catch (error) {
      toast.error(`停止批量同步失败：${(error as Error).message}`)
    } finally {
      if (!keepStopping) {
        setStoppingBatchId((prev) => (prev === targetId ? null : prev))
      }
    }
  }

  const totalPages = Math.ceil(filteredUsers.length / pageSize)
  // 删除用户后列表变短，当前页可能越界
  const safePage = Math.min(currentPage, Math.max(1, totalPages))
  const paginatedUsers = useMemo(() => {
    const start = (safePage - 1) * pageSize
    return filteredUsers.slice(start, start + pageSize)
  }, [filteredUsers, safePage, pageSize])

  useEffect(() => {
    setCurrentPage(1)
  }, [
    searchTerm,
    pageSize,
    sortBy,
    showInHomeFilter,
    autoSyncFilter,
    downloadStatusFilter,
    platformFilter
  ])

  useEffect(() => {
    if (currentPage !== safePage) setCurrentPage(safePage)
  }, [currentPage, safePage])

  const checkClipboard = useCallback(async () => {
    try {
      const text = await navigator.clipboard.readText()
      const link = text ? extractCreatorLink(text) : null
      if (link) {
        setClipboardStatus({ detected: true, type: null, url: link.url })
        setUrl(link.url)
        return
      }
      setClipboardStatus({ detected: false, type: null, url: '' })
    } catch {
      setClipboardStatus({ detected: false, type: null, url: '' })
    }
  }, [])

  useEffect(() => {
    if (!draftLink) return
    setUrl(draftLink)
    setAddForm(blankCreatorForm())
    if (open) {
      skipClipboard.current = false
    } else {
      skipClipboard.current = true
      setOpen(true)
    }
    const next = new URLSearchParams(searchParams)
    next.delete('draft')
    setSearchParams(next, { replace: true })
  }, [draftLink, open, searchParams, setSearchParams])

  useEffect(() => {
    if (open) {
      if (skipClipboard.current) {
        skipClipboard.current = false
        return
      }
      setAddForm(blankCreatorForm())
      checkClipboard()
    } else {
      setClipboardStatus({ detected: false, type: null, url: '' })
    }
  }, [open, checkClipboard])

  const loadUsers = async () => {
    try {
      const data = await window.api.user.getAll()
      setUsers(data)
      setDetailUser((prev) => (prev ? (data.find((user) => user.id === prev.id) ?? null) : null))
    } catch (error) {
      toast.error(`加载用户列表失败: ${(error as Error).message}`)
    }
  }

  const handleAddUser = async () => {
    const trimmed = url.trim()
    const platform = detectCreatorPlatform(trimmed)
    if (!trimmed || !platform) {
      toast.error('请粘贴抖音、哔哩哔哩或快手的创作者主页或作品链接')
      return
    }
    if (addForm.auto_sync && addForm.sync_cron) {
      const valid = await window.api.sync.validateCron(addForm.sync_cron)
      if (!valid) {
        toast.error('同步计划不是合法的 Cron 表达式')
        return
      }
    }
    if (platform === 'douyin' && addForm.live_record && addForm.live_check_cron) {
      const valid = await window.api.sync.validateCron(addForm.live_check_cron)
      if (!valid) {
        toast.error('直播检测计划不是合法的 Cron 表达式')
        return
      }
    }

    setLoading(true)
    try {
      const result = await window.api.user.add(trimmed, {
        max_download_count: addForm.max_download_count,
        show_in_home: addForm.show_in_home,
        auto_sync: addForm.auto_sync,
        sync_cron: addForm.sync_cron,
        live_record: platform === 'douyin' ? addForm.live_record : false,
        live_check_cron: platform === 'douyin' ? addForm.live_check_cron : '',
        platform_settings: platform === 'bilibili' ? addForm.bilibili : undefined
      })
      const { user, isNewUser, postDownload } = result
      const prefix = isNewUser ? `用户 ${user.nickname} 添加成功` : `用户 ${user.nickname} 已存在`
      if (postDownload.status === 'downloading') {
        toast.success(`${prefix}，正在后台下载作品...`)
      } else if (postDownload.status === 'already-downloaded') {
        toast.success(`${prefix}，该作品已下载过`)
      } else if (isNewUser) {
        toast.success(prefix)
      } else {
        toast.info(prefix)
      }
      setOpen(false)
      setUrl('')
      setClipboardStatus({ detected: false, type: null, url: '' })
      loadUsers()
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '添加失败')
    } finally {
      setLoading(false)
    }
  }

  const handleRefresh = async (user: DbUser) => {
    setRefreshingId(user.id)
    try {
      await window.api.user.refresh(user.id)
      toast.success('用户信息已更新')
      loadUsers()
    } catch {
      toast.error('更新失败')
    } finally {
      setRefreshingId(null)
    }
  }

  const handleDeleteConfirm = async () => {
    if (!deleteConfirm) return
    setDeleteLoading(true)
    try {
      await window.api.user.delete(deleteConfirm.id, deleteFiles)
      toast.success(deleteFiles ? '用户及文件已删除' : '用户已删除')
      setDeleteConfirm(null)
      setDeleteFiles(false)
      loadUsers()
    } catch {
      toast.error('删除失败')
    } finally {
      setDeleteLoading(false)
    }
  }

  const handleBatchRefresh = async () => {
    if (users.length === 0) {
      toast.error('没有可刷新的用户')
      return
    }

    setBatchRefreshing(true)
    toast.info(`开始刷新 ${users.length} 个用户...`)

    try {
      const usersToRefresh = users.map((u) => ({
        id: u.id,
        homepage_url: u.homepage_url,
        nickname: u.nickname
      }))
      const result = await window.api.user.batchRefresh(usersToRefresh)

      if (result.success > 0) {
        toast.success(`刷新完成: ${result.success} 成功, ${result.failed} 失败`)
      } else {
        toast.error(`刷新失败: ${result.failed} 个用户`)
      }

      loadUsers()
    } catch {
      toast.error('批量刷新失败')
    } finally {
      setBatchRefreshing(false)
    }
  }

  const handleToggleShowInHome = async (user: DbUser) => {
    try {
      await window.api.user.setShowInHome(user.id, !user.show_in_home)
      setUsers((prev) =>
        prev.map((u) => (u.id === user.id ? { ...u, show_in_home: u.show_in_home ? 0 : 1 } : u))
      )
    } catch {
      toast.error('更新失败')
    }
  }

  const handleOpenEdit = (user: DbUser) => {
    setEditingUser(user)
    setEditForm({
      remark: user.remark || '',
      max_download_count: user.max_download_count || 0,
      show_in_home: !!user.show_in_home,
      auto_sync: !!user.auto_sync,
      sync_cron: user.sync_cron || '',
      live_record: !!user.live_record,
      live_check_cron: user.live_check_cron || '',
      bilibili: parseBilibiliCreatorSettings(user.platform_settings)
    })
    setCronValid(true)
    setLiveCronValid(true)
  }

  const handleSaveEdit = async () => {
    if (!editingUser) return
    setEditLoading(true)
    try {
      if (editForm.auto_sync && editForm.sync_cron) {
        const valid = await window.api.sync.validateCron(editForm.sync_cron)
        if (!valid) {
          setCronValid(false)
          toast.error('Cron 表达式无效')
          return
        }
      }
      if (editForm.live_record && editForm.live_check_cron) {
        const valid = await window.api.sync.validateCron(editForm.live_check_cron)
        if (!valid) {
          setLiveCronValid(false)
          toast.error('直播检测 Cron 表达式无效')
          return
        }
      }
      await window.api.user.updateSettings(editingUser.id, {
        remark: editForm.remark,
        max_download_count: editForm.max_download_count,
        show_in_home: editForm.show_in_home,
        auto_sync: editForm.auto_sync,
        sync_cron: editForm.sync_cron,
        live_record: editForm.live_record,
        live_check_cron: editForm.live_check_cron,
        platform_settings:
          normalizeCreatorPlatform(editingUser.platform) === 'bilibili'
            ? editForm.bilibili
            : undefined
      })
      toast.success('保存成功')
      setEditingUser(null)
      loadUsers()
    } catch {
      toast.error('保存失败')
    } finally {
      setEditLoading(false)
    }
  }

  const handleToggleSelect = (id: number) => {
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) {
        next.delete(id)
      } else {
        next.add(id)
      }
      return next
    })
  }

  const handleSelectAll = () => {
    const pageIds = paginatedUsers.map((u) => u.id)
    const allPageSelected = pageIds.every((id) => selectedIds.has(id))
    if (allPageSelected) {
      setSelectedIds((prev) => {
        const next = new Set(prev)
        pageIds.forEach((id) => next.delete(id))
        return next
      })
    } else {
      setSelectedIds((prev) => new Set([...prev, ...pageIds]))
    }
  }

  const handleOpenBatchEdit = () => {
    if (selectedIds.size === 0) {
      toast.error('请先选择用户')
      return
    }
    setBatchForm({ max_download_count: 0, show_in_home: true, auto_sync: false, sync_cron: '' })
    setBatchEnabled({
      max_download_count: false,
      show_in_home: false,
      auto_sync: false,
      sync_cron: false
    })
    setBatchCronValid(true)
    setBatchEditOpen(true)
  }

  const handleSaveBatchEdit = async () => {
    const hasEnabled = Object.values(batchEnabled).some(Boolean)
    if (!hasEnabled) {
      toast.error('请至少勾选一个要修改的设置项')
      return
    }
    // sync_cron 的勾选框只在开启自动同步时可见，关掉后残留的勾选不应写入
    const applySyncCron = batchEnabled.auto_sync && batchForm.auto_sync && batchEnabled.sync_cron
    setBatchLoading(true)
    try {
      if (applySyncCron && batchForm.sync_cron) {
        const valid = await window.api.sync.validateCron(batchForm.sync_cron)
        if (!valid) {
          setBatchCronValid(false)
          toast.error('Cron 表达式无效')
          return
        }
      }
      const input: Record<string, unknown> = {}
      if (batchEnabled.max_download_count) input.max_download_count = batchForm.max_download_count
      if (batchEnabled.show_in_home) input.show_in_home = batchForm.show_in_home
      if (batchEnabled.auto_sync) input.auto_sync = batchForm.auto_sync
      if (applySyncCron) input.sync_cron = batchForm.sync_cron
      await window.api.user.batchUpdateSettings(Array.from(selectedIds), input)
      toast.success(`已更新 ${selectedIds.size} 个用户`)
      setBatchEditOpen(false)
      setSelectedIds(new Set())
      loadUsers()
    } catch {
      toast.error('批量更新失败')
    } finally {
      setBatchLoading(false)
    }
  }

  const handleStartSync = async (user: DbUser, fullSync = false) => {
    if (syncingUserIds.has(user.id)) return
    try {
      setSyncingUserIds((prev) => new Set(prev).add(user.id))
      await window.api.sync.start(user.id, { fullSync })
    } catch (error) {
      setSyncingUserIds((prev) => {
        const next = new Set(prev)
        next.delete(user.id)
        return next
      })
      void loadUsers()
      toast.error(error instanceof Error ? error.message : '同步失败')
    }
  }

  const handleStopSync = async (userId: number) => {
    try {
      await window.api.sync.stop(userId)
      toast.info('正在停止同步...')
    } catch {
      toast.error('停止同步失败')
    }
  }

  const handleBatchCreateDownloadTask = async () => {
    if (selectedIds.size === 0) {
      toast.error('请先选择用户')
      return
    }
    try {
      const selectedUsers = users.filter((u) => selectedIds.has(u.id))
      const names = selectedUsers.map((u) => u.nickname).join('、')
      const displayName = names.length > 20 ? names.substring(0, 20) + '...' : names
      const task = await window.api.task.create({
        name: `下载 ${displayName}`,
        user_ids: Array.from(selectedIds)
      })
      toast.success(`已创建任务: ${task.name}`, {
        action: {
          label: '开始下载',
          onClick: () => window.api.download.start(task.id)
        }
      })
      setSelectedIds(new Set())
    } catch {
      toast.error('创建任务失败')
    }
  }

  return (
    <Page>
      <PageHeader
        title="创作者"
        actions={
          <div className="flex items-center gap-2">
            <Button
              variant="outline"
              disabled={batchBusy || !filteredUsers.length}
              onClick={() => void syncMatching(false)}
            >
              {batchBusy ? (
                <Loader2 className="mr-2 size-4 animate-spin" />
              ) : (
                <RefreshCw className="mr-2 size-4" />
              )}
              {batchBusy
                ? '正在同步'
                : `${hasFilter ? '同步筛选结果' : '同步全部'}（${filteredUsers.length}）`}
            </Button>
            <Button
              variant="outline"
              disabled={batchBusy || !filteredUsers.length}
              onClick={() => void syncMatching(true)}
              title="忽略增量边界，完整重扫（仍受原筛选与下载上限约束）"
            >
              <RotateCcw className="mr-2 size-4" />
              {hasFilter ? '全量同步筛选结果' : '全量同步全部'}（{filteredUsers.length}）
            </Button>
            <Button
              onClick={() => setOpen(true)}
              className="bg-[#0A84FF] hover:bg-[#0A84FF]/90 text-white"
            >
              <Plus className="h-4 w-4 mr-2" />
              添加创作者
            </Button>
          </div>
        }
      />

      <PageBody width="wide">
        <div className="flex items-start gap-4">
          {/* User List Card */}
          <div className="min-w-0 flex-1 bg-white rounded-2xl border border-[#E5E5E7] shadow-sm overflow-hidden">
            {/* List Header */}
            <div className="border-b border-[#E5E5E7] px-5 py-4 space-y-4">
              <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
                <div>
                  <div className="flex items-center gap-3">
                    <span className="text-base font-semibold text-[#1D1D1F]">用户列表</span>
                    <span className="text-[13px] text-[#A1A1A6]">
                      ({filteredUsers.length}/{users.length})
                    </span>
                  </div>
                  <p className="text-xs text-[#6E6E73] mt-1">管理用户、同步与下载策略</p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {selectedIds.size > 0 && (
                    <>
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={handleBatchCreateDownloadTask}
                        className="border-[#E5E5E7] text-[#1D1D1F]"
                      >
                        <Download className="h-4 w-4 mr-2" />
                        批量下载 ({selectedIds.size})
                      </Button>
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={handleOpenBatchEdit}
                        className="border-[#E5E5E7] text-[#1D1D1F]"
                      >
                        <Settings2 className="h-4 w-4 mr-2" />
                        批量编辑
                      </Button>
                    </>
                  )}
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={handleBatchRefresh}
                    disabled={batchRefreshing || users.length === 0}
                    className="border-[#E5E5E7] text-[#1D1D1F]"
                  >
                    {batchRefreshing ? (
                      <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                    ) : (
                      <RotateCcw className="h-4 w-4 mr-2" />
                    )}
                    刷新全部
                  </Button>
                </div>
              </div>

              <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
                <div className="relative w-full max-w-sm">
                  <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-[#A1A1A6]" />
                  <Input
                    value={searchTerm}
                    onChange={(e) => setSearchTerm(e.target.value)}
                    placeholder="搜索用户..."
                    className="h-10 w-full pl-9 border-[#E5E5E7] text-sm"
                  />
                </div>
                <div className="flex items-center gap-2 text-xs text-[#6E6E73]">
                  <SlidersHorizontal className="h-4 w-4" />
                  <span className="font-medium">筛选条件</span>
                </div>
              </div>
            </div>

            {/* Filter Row */}
            <div className="border-b border-[#E5E5E7] px-5 py-3 bg-[#F5F5F7]/60">
              <div className="flex flex-wrap items-center gap-2">
                <select
                  value={showInHomeFilter}
                  onChange={(e) => setShowInHomeFilter(e.target.value as ShowInHomeFilter)}
                  className="h-9 px-3 text-xs border border-[#E5E5E7] rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-[#0A84FF]/20"
                >
                  <option value="all">首页显示: 全部</option>
                  <option value="yes">首页显示: 是</option>
                  <option value="no">首页显示: 否</option>
                </select>
                <select
                  value={autoSyncFilter}
                  onChange={(e) => setAutoSyncFilter(e.target.value as AutoSyncFilter)}
                  className="h-9 px-3 text-xs border border-[#E5E5E7] rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-[#0A84FF]/20"
                >
                  <option value="all">自动同步: 全部</option>
                  <option value="yes">自动同步: 开启</option>
                  <option value="no">自动同步: 关闭</option>
                </select>
                <select
                  value={platformFilter}
                  onChange={(e) => setPlatformFilter(e.target.value as PlatformFilter)}
                  className="h-9 px-3 text-xs border border-[#E5E5E7] rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-[#0A84FF]/20"
                >
                  <option value="all">平台: 全部</option>
                  <option value="douyin">平台: 抖音</option>
                  <option value="bilibili">平台: 哔哩哔哩</option>
                  <option value="kuaishou">平台: 快手</option>
                </select>
                <select
                  value={downloadStatusFilter}
                  onChange={(e) => setDownloadStatusFilter(e.target.value as DownloadStatusFilter)}
                  className="h-9 px-3 text-xs border border-[#E5E5E7] rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-[#0A84FF]/20"
                >
                  <option value="all">下载状态: 全部</option>
                  <option value="completed">下载状态: 已完成</option>
                  <option value="partial">下载状态: 部分下载</option>
                  <option value="none">下载状态: 未开始</option>
                </select>
                <select
                  value={sortBy}
                  onChange={(e) => setSortBy(e.target.value as SortOption)}
                  className="h-9 px-3 text-xs border border-[#E5E5E7] rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-[#0A84FF]/20"
                >
                  <option value="default">排序: 默认</option>
                  <option value="undownloaded">排序: 未下载数</option>
                  <option value="total">排序: 总作品数</option>
                </select>
              </div>
            </div>

            {batchState && (
              <div
                role="status"
                className="flex items-center justify-between gap-3 border-b border-[#E5E5E7] bg-[#F5F9FF] px-5 py-2 text-xs text-[#34537A] tabular-nums"
              >
                <div className="min-w-0 truncate">
                  {batchState.status === 'running'
                    ? `正在同步 ${Math.min(batchState.processed + 1, batchState.total)}/${batchState.total} ${batchState.currentNickname}`
                    : batchState.status === 'stopped'
                      ? `批量同步已停止 ${batchState.processed}/${batchState.total}`
                      : `批量同步结束 ${batchState.processed}/${batchState.total}`}{' '}
                  · 成功 {batchState.succeeded} · 失败 {batchState.failed} · 跳过{' '}
                  {batchState.skipped}
                </div>
                {stopBatchVisible && (
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={stopBatchPending || !canStopBatch(batchState, stoppingBatchId)}
                    onClick={() => void handleStopBatch()}
                    className="h-7 shrink-0 border-[#C7D7EB] bg-white px-2 text-xs text-[#34537A] hover:bg-[#EAF2FF]"
                  >
                    {stopBatchPending ? (
                      <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Square className="mr-1 h-3.5 w-3.5" />
                    )}
                    {stopBatchPending ? '正在停止...' : '停止批量同步'}
                  </Button>
                )}
              </div>
            )}
            <div className="overflow-x-auto">
              <div>
                {/* Table Header */}
                <div className="h-12 flex items-center px-5 bg-[#F5F5F7] text-[12px] font-semibold text-[#6E6E73] uppercase tracking-wide">
                  <div className="w-9">
                    <Checkbox
                      checked={
                        paginatedUsers.length > 0 &&
                        paginatedUsers.every((u) => selectedIds.has(u.id))
                      }
                      onCheckedChange={handleSelectAll}
                    />
                  </div>
                  <div className="min-w-0 flex-1">用户</div>
                  <div className="w-20 text-center">粉丝</div>
                  <div className="w-24 text-center">下载进度</div>
                  <div className="w-14 text-center">限制</div>
                  <div className="w-44">最近同步</div>
                  <div className="w-12 text-center">首页</div>
                  <div className="w-52 text-right">操作</div>
                </div>

                {/* Table Body */}
                {paginatedUsers.length === 0 ? (
                  <div className="py-20 flex flex-col items-center justify-center text-[#6E6E73]">
                    <div className="h-16 w-16 rounded-full bg-[#F2F2F4] flex items-center justify-center mb-4">
                      <User className="h-8 w-8 text-[#A1A1A6]" />
                    </div>
                    <p className="text-base font-medium">暂无用户</p>
                    <p className="text-sm mt-1 text-[#A1A1A6]">点击上方添加创作者按钮开始</p>
                  </div>
                ) : (
                  paginatedUsers.map((user) => (
                    <div
                      key={user.id}
                      onClick={() => setDetailUser(user)}
                      className={`h-[72px] flex items-center px-5 border-b border-[#E5E5E7] hover:bg-[#F2F2F4]/50 transition-colors group cursor-pointer ${
                        detailUser?.id === user.id ? 'bg-[#E8F0FE]/40' : ''
                      }`}
                    >
                      {/* 行内控件自己处理点击，不冒泡到整行，否则会顺带打开详情 */}
                      <div className="w-9" onClick={(e) => e.stopPropagation()}>
                        <Checkbox
                          checked={selectedIds.has(user.id)}
                          onCheckedChange={() => handleToggleSelect(user.id)}
                        />
                      </div>
                      <div className="min-w-0 flex-1 flex items-center gap-3">
                        <Avatar className="h-10 w-10">
                          <AvatarImage src={getAvatarUrl(user)} className="object-cover" />
                          <AvatarFallback className="bg-[#E8F0FE] text-[#0A84FF]">
                            {user.nickname?.charAt(0).toUpperCase() || 'U'}
                          </AvatarFallback>
                        </Avatar>
                        <div className="min-w-0">
                          <p className="truncate font-medium text-[#1D1D1F]">{user.nickname}</p>
                          <p className="mt-0.5 flex min-w-0 items-center gap-1.5 text-xs text-[#A1A1A6]">
                            <span className="truncate">
                              @{user.unique_id || user.short_id || '-'}
                            </span>
                            <span className="shrink-0 text-[10px] font-medium text-[#6E6E73]">
                              {CREATOR_PLATFORM_LABEL[normalizeCreatorPlatform(user.platform)]}
                            </span>
                            {user.auto_sync ? (
                              <span
                                className="inline-flex shrink-0 items-center gap-0.5 text-[10px] font-medium text-green-600"
                                title="自动同步"
                              >
                                <Clock className="h-3 w-3" />
                                自动
                              </span>
                            ) : (
                              <span className="shrink-0 text-[10px] text-[#A1A1A6]">手动</span>
                            )}
                          </p>
                        </div>
                      </div>
                      <div className="w-20 text-center">
                        <Badge
                          variant="outline"
                          className="font-medium border-[#E5E5E7] text-[#6E6E73]"
                        >
                          {formatCompactNumber(user.follower_count)}
                        </Badge>
                      </div>
                      <div className="w-24 flex flex-col items-center gap-1">
                        <span className="text-sm font-medium text-[#1D1D1F]">
                          {user.downloaded_count} / {user.aweme_count}
                        </span>
                        <div className="w-20 h-1.5 bg-[#E5E5E7] rounded-full overflow-hidden">
                          <div
                            className="h-full bg-[#0A84FF] rounded-full transition-all"
                            style={{
                              width: `${user.aweme_count > 0 ? (user.downloaded_count / user.aweme_count) * 100 : 0}%`
                            }}
                          />
                        </div>
                      </div>
                      <div className="w-14 text-center">
                        <span className="text-sm text-[#6E6E73]">
                          {user.max_download_count > 0 ? user.max_download_count : '-'}
                        </span>
                      </div>
                      <SyncSummary
                        user={user}
                        running={syncingUserIds.has(user.id)}
                        progress={syncProgressMap.get(user.id)}
                      />
                      <div
                        className="w-12 flex justify-center"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <Switch
                          checked={!!user.show_in_home}
                          onCheckedChange={() => handleToggleShowInHome(user)}
                        />
                      </div>
                      <div
                        className="w-52 flex justify-end gap-0.5 opacity-60 group-hover:opacity-100 transition-opacity"
                        onClick={(e) => e.stopPropagation()}
                      >
                        {syncingUserIds.has(user.id) ? (
                          <Button
                            variant="ghost"
                            size="icon"
                            className="h-8 w-8 text-[#0A84FF] hover:text-[#0A84FF]"
                            onClick={() => handleStopSync(user.id)}
                            title="停止同步"
                          >
                            <Square className="h-4 w-4" />
                          </Button>
                        ) : (
                          <Button
                            variant="ghost"
                            size="icon"
                            className="h-8 w-8 text-[#6E6E73] hover:text-green-600"
                            onClick={() => handleStartSync(user)}
                            title="开始同步"
                          >
                            <Play className="h-4 w-4" />
                          </Button>
                        )}
                        <Button
                          variant="ghost"
                          size="icon"
                          className="h-8 w-8 text-[#6E6E73] hover:text-[#0A84FF]"
                          onClick={() => handleStartSync(user, true)}
                          disabled={syncingUserIds.has(user.id)}
                          title="全量同步"
                          aria-label={`全量同步：${user.nickname}`}
                        >
                          <RotateCcw className="h-4 w-4" />
                        </Button>
                        <Button
                          variant="ghost"
                          size="icon"
                          className="h-8 w-8 text-[#6E6E73] hover:text-[#0A84FF]"
                          onClick={() =>
                            window.api.system.openInAppBrowser(user.homepage_url, user.nickname)
                          }
                          title="打开主页"
                        >
                          <ExternalLink className="h-4 w-4" />
                        </Button>
                        <Button
                          variant="ghost"
                          size="icon"
                          className="h-8 w-8 text-[#6E6E73] hover:text-[#1D1D1F]"
                          onClick={() => handleOpenEdit(user)}
                          title="编辑"
                        >
                          <Pencil className="h-4 w-4" />
                        </Button>
                        <Button
                          variant="ghost"
                          size="icon"
                          className="h-8 w-8 text-[#6E6E73] hover:text-[#1D1D1F]"
                          onClick={() => handleRefresh(user)}
                          disabled={refreshingId === user.id}
                          title="刷新信息"
                        >
                          <RefreshCw
                            className={`h-4 w-4 ${refreshingId === user.id ? 'animate-spin' : ''}`}
                          />
                        </Button>
                        <Button
                          variant="ghost"
                          size="icon"
                          className="h-8 w-8 text-[#6E6E73] hover:text-red-500"
                          onClick={() => {
                            setDeleteConfirm({ id: user.id, nickname: user.nickname })
                            setDeleteFiles(false)
                          }}
                          title="删除用户"
                        >
                          <Trash2 className="h-4 w-4" />
                        </Button>
                      </div>
                    </div>
                  ))
                )}
              </div>
            </div>
            {/* Pagination */}
            {filteredUsers.length > 0 && (
              <div className="h-14 flex items-center justify-between px-5 border-t border-[#E5E5E7]">
                <div className="flex items-center gap-4">
                  <span className="text-sm text-[#6E6E73]">
                    第 {safePage} / {totalPages || 1} 页
                  </span>
                  <div className="flex items-center gap-2">
                    <span className="text-sm text-[#6E6E73]">每页</span>
                    <input
                      type="number"
                      min={1}
                      value={pageSize}
                      onChange={(e) => {
                        const v = parseInt(e.target.value, 10)
                        if (v > 0) setPageSize(v)
                      }}
                      className="h-8 w-16 px-2 text-sm text-center border border-[#E5E5E7] rounded-md bg-white focus:outline-none focus:ring-2 focus:ring-[#0A84FF]/20"
                    />
                    <span className="text-sm text-[#6E6E73]">条</span>
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => setCurrentPage(Math.max(1, safePage - 1))}
                    disabled={safePage === 1}
                    className="border-[#E5E5E7]"
                  >
                    <ChevronLeft className="h-4 w-4" />
                    上一页
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => setCurrentPage(Math.min(totalPages, safePage + 1))}
                    disabled={safePage >= totalPages || totalPages === 0}
                    className="border-[#E5E5E7]"
                  >
                    下一页
                    <ChevronRight className="h-4 w-4" />
                  </Button>
                </div>
              </div>
            )}
          </div>
          {detailUser && (
            <CreatorDetailPanel
              user={detailUser}
              syncing={syncingUserIds.has(detailUser.id)}
              onEdit={handleOpenEdit}
              onDelete={(u) => setDeleteConfirm({ id: u.id, nickname: u.nickname })}
              onStartSync={handleStartSync}
              onStartFullSync={(user) => handleStartSync(user, true)}
              onStopSync={handleStopSync}
              onClose={() => setDetailUser(null)}
            />
          )}
        </div>
      </PageBody>

      {/* Add User Modal */}
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-[560px] p-0 overflow-hidden" showCloseButton={false}>
          <div className="h-[60px] flex items-center justify-between px-6 border-b border-[#E5E5E7]">
            <h2 className="text-lg font-semibold text-[#1D1D1F]">添加创作者</h2>
            <button
              onClick={() => setOpen(false)}
              className="h-8 w-8 flex items-center justify-center rounded-lg hover:bg-[#F2F2F4] transition-colors"
            >
              <X className="h-5 w-5 text-[#A1A1A6]" />
            </button>
          </div>
          <div className="max-h-[70vh] overflow-y-auto p-6 space-y-5">
            <div className="space-y-2">
              <Label className="text-sm font-medium text-[#1D1D1F]">创作者主页或作品链接</Label>
              <Input
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                placeholder="抖音、哔哩哔哩或快手链接"
                disabled={loading}
                className="h-11 border-[#E5E5E7]"
              />
              {detectCreatorPlatform(url) === 'kuaishou' && (
                <p className="text-xs text-red-500">{KUAISHOU_RISK_NOTICE}</p>
              )}
            </div>
            <CreatorSettingsFields
              platform={detectCreatorPlatform(url)}
              form={addForm}
              showRemark={false}
              onChange={(patch) => setAddForm((current) => ({ ...current, ...patch }))}
            />
          </div>
          <div className="h-[72px] flex items-center justify-end gap-3 px-6 border-t border-[#E5E5E7]">
            <Button
              variant="outline"
              onClick={() => setOpen(false)}
              disabled={loading}
              className="h-10 px-5 border-[#E5E5E7]"
            >
              取消
            </Button>
            <Button
              onClick={handleAddUser}
              disabled={loading || !url.trim()}
              className="h-10 px-5 bg-[#0A84FF] hover:bg-[#0A84FF]/90 text-white"
            >
              {loading ? (
                <>
                  <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                  获取中...
                </>
              ) : (
                <>
                  <Plus className="h-4 w-4 mr-2" />
                  添加创作者
                </>
              )}
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      {/* Edit User Dialog */}
      <Dialog open={!!editingUser} onOpenChange={(open) => !open && setEditingUser(null)}>
        <DialogContent className="sm:max-w-[560px]">
          <DialogHeader>
            <DialogTitle>编辑用户</DialogTitle>
            <DialogDescription>修改 {editingUser?.nickname} 的设置</DialogDescription>
          </DialogHeader>
          <div className="max-h-[70vh] overflow-y-auto py-4">
            <CreatorSettingsFields
              platform={editingUser ? normalizeCreatorPlatform(editingUser.platform) : null}
              form={editForm}
              cronValid={cronValid}
              liveCronValid={liveCronValid}
              onCronEdit={() => setCronValid(true)}
              onLiveCronEdit={() => setLiveCronValid(true)}
              onChange={(patch) => setEditForm((current) => ({ ...current, ...patch }))}
            />
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setEditingUser(null)} disabled={editLoading}>
              取消
            </Button>
            <Button onClick={handleSaveEdit} disabled={editLoading}>
              {editLoading ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : null}
              保存
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Batch Edit Dialog */}
      <Dialog open={batchEditOpen} onOpenChange={setBatchEditOpen}>
        <DialogContent className="sm:max-w-[420px]">
          <DialogHeader>
            <DialogTitle>批量编辑</DialogTitle>
            <DialogDescription>批量修改 {selectedIds.size} 个用户的设置</DialogDescription>
          </DialogHeader>
          <div className="space-y-4 py-4">
            <p className="text-xs text-[#6E6E73]">勾选需要修改的设置项，未勾选的将保持原值不变</p>
            <div className="space-y-2">
              <div className="flex items-center gap-2">
                <Checkbox
                  checked={batchEnabled.max_download_count}
                  onCheckedChange={(checked) =>
                    setBatchEnabled((e) => ({ ...e, max_download_count: !!checked }))
                  }
                />
                <Label className={!batchEnabled.max_download_count ? 'text-[#A1A1A6]' : ''}>
                  单次下载限制
                </Label>
              </div>
              <Input
                type="number"
                min={0}
                disabled={!batchEnabled.max_download_count}
                value={batchForm.max_download_count}
                onChange={(e) =>
                  setBatchForm((f) => ({
                    ...f,
                    max_download_count: parseInt(e.target.value) || 0
                  }))
                }
                placeholder="0 表示使用全局设置"
              />
            </div>
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Checkbox
                  checked={batchEnabled.show_in_home}
                  onCheckedChange={(checked) =>
                    setBatchEnabled((e) => ({ ...e, show_in_home: !!checked }))
                  }
                />
                <Label className={!batchEnabled.show_in_home ? 'text-[#A1A1A6]' : ''}>
                  在首页显示
                </Label>
              </div>
              <Switch
                disabled={!batchEnabled.show_in_home}
                checked={batchForm.show_in_home}
                onCheckedChange={(checked) =>
                  setBatchForm((f) => ({ ...f, show_in_home: checked }))
                }
              />
            </div>
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Checkbox
                  checked={batchEnabled.auto_sync}
                  onCheckedChange={(checked) =>
                    setBatchEnabled((e) => ({ ...e, auto_sync: !!checked }))
                  }
                />
                <Label className={!batchEnabled.auto_sync ? 'text-[#A1A1A6]' : ''}>自动同步</Label>
              </div>
              <Switch
                disabled={!batchEnabled.auto_sync}
                checked={batchForm.auto_sync}
                onCheckedChange={(checked) => setBatchForm((f) => ({ ...f, auto_sync: checked }))}
              />
            </div>
            {batchEnabled.auto_sync && batchForm.auto_sync && (
              <div className="space-y-2">
                <div className="flex items-center gap-2">
                  <Checkbox
                    checked={batchEnabled.sync_cron}
                    onCheckedChange={(checked) =>
                      setBatchEnabled((e) => ({ ...e, sync_cron: !!checked }))
                    }
                  />
                  <Label className={!batchEnabled.sync_cron ? 'text-[#A1A1A6]' : ''}>
                    同步计划 (Cron)
                  </Label>
                </div>
                <Input
                  disabled={!batchEnabled.sync_cron}
                  value={batchForm.sync_cron}
                  onChange={(e) => {
                    setBatchForm((f) => ({ ...f, sync_cron: e.target.value }))
                    setBatchCronValid(true)
                  }}
                  placeholder="0 8 * * *"
                  className={!batchCronValid ? 'border-red-500' : ''}
                />
                <CronPresetRow
                  value={batchForm.sync_cron}
                  disabled={!batchEnabled.sync_cron}
                  onPick={(cron) => {
                    setBatchForm((f) => ({ ...f, sync_cron: cron }))
                    setBatchCronValid(true)
                  }}
                />
                {!batchCronValid && <p className="text-xs text-red-500">Cron 表达式无效</p>}
              </div>
            )}
          </div>
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => setBatchEditOpen(false)}
              disabled={batchLoading}
            >
              取消
            </Button>
            <Button onClick={handleSaveBatchEdit} disabled={batchLoading}>
              {batchLoading ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : null}
              应用到 {selectedIds.size} 个用户
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Delete Confirm Dialog */}
      <Dialog open={!!deleteConfirm} onOpenChange={(open) => !open && setDeleteConfirm(null)}>
        <DialogContent className="sm:max-w-[400px]">
          <DialogHeader>
            <DialogTitle>确认删除</DialogTitle>
            <DialogDescription>
              确定要删除用户{' '}
              <span className="font-medium text-[#1D1D1F]">{deleteConfirm?.nickname}</span> 吗？
            </DialogDescription>
          </DialogHeader>
          <div className="py-4">
            <label className="flex items-center gap-3 p-3 rounded-lg border border-[#E5E5E7] hover:bg-[#F2F2F4] cursor-pointer transition-colors">
              <Checkbox
                checked={deleteFiles}
                onCheckedChange={(checked) => setDeleteFiles(!!checked)}
              />
              <div>
                <p className="text-sm font-medium text-[#1D1D1F]">同时删除已下载文件</p>
                <p className="text-xs text-[#A1A1A6] mt-0.5">
                  删除该用户下载到本地的所有视频和图片文件
                </p>
              </div>
            </label>
            {deleteFiles && (
              <p className="text-xs text-red-500 mt-2 px-1">此操作不可撤销，文件将被永久删除</p>
            )}
          </div>
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => setDeleteConfirm(null)}
              disabled={deleteLoading}
            >
              取消
            </Button>
            <Button variant="destructive" onClick={handleDeleteConfirm} disabled={deleteLoading}>
              {deleteLoading ? (
                <Loader2 className="h-4 w-4 mr-2 animate-spin" />
              ) : (
                <Trash2 className="h-4 w-4 mr-2" />
              )}
              确认删除
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Page>
  )
}
