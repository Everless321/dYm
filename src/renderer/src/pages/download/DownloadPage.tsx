import { Page, PageBody } from '@/components/layout/Page'
import { PageHeader } from '@/components/layout/PageHeader'
import { useState, useEffect, useMemo, useCallback, useRef } from 'react'
import { useNavigate } from 'react-router-dom'
import { toast } from 'sonner'
import {
  Plus,
  FileText,
  Pencil,
  Trash2,
  Download,
  Clock,
  CheckCircle2,
  XCircle,
  Loader2,
  ChevronLeft,
  ChevronRight,
  Timer,
  X,
  Play,
  Copy,
  Eraser,
  RotateCw,
  RotateCcw,
  Square
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Badge } from '@/components/ui/badge'
import { Checkbox } from '@/components/ui/checkbox'
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar'
import { getAvatarUrl } from '@/lib/utils'
import { ScrollArea } from '@/components/ui/scroll-area'
import { Switch } from '@/components/ui/switch'
import { Label } from '@/components/ui/label'
import { Dialog, DialogContent, DialogFooter } from '@/components/ui/dialog'
import { formatUnixTime } from '@/lib/format'

const PAGE_SIZE = 10
const LOG_DISPLAY_LIMIT = 200

const statusConfig = {
  pending: { label: '待执行', icon: Clock, color: 'text-[#6E6E73]', bg: 'bg-[#F2F2F4]' },
  running: { label: '执行中', icon: Loader2, color: 'text-[#0A84FF]', bg: 'bg-[#E8F0FE]' },
  completed: { label: '已完成', icon: CheckCircle2, color: 'text-green-600', bg: 'bg-green-50' },
  failed: { label: '失败', icon: XCircle, color: 'text-red-600', bg: 'bg-red-50' }
}

const logLevelStyle: Record<SyncLogEntry['level'], { row: string; badge: string; label: string }> =
  {
    info: { row: 'text-[#6E6E73]', badge: 'bg-[#F2F2F4] text-[#6E6E73]', label: '信息' },
    success: { row: 'text-green-700', badge: 'bg-green-50 text-green-700', label: '成功' },
    warn: { row: 'text-amber-700', badge: 'bg-amber-50 text-amber-700', label: '警告' },
    error: { row: 'text-red-600', badge: 'bg-red-50 text-red-600', label: '失败' }
  }

const logStageLabels: Record<string, string> = {
  'task-start': '开始任务',
  'task-user-start': '开始处理用户',
  'task-download': '下载进度',
  'task-user-done': '用户完成',
  'task-user-cancelled': '用户取消',
  'task-user-failed': '用户失败',
  'task-user-unavailable': '永久失效',
  'task-done': '任务完成',
  'task-failed': '任务失败',
  'task-cancelled': '任务取消',
  'sync-start': '开始同步',
  'sync-fetch': '获取作品',
  'sync-download': '下载进度',
  'sync-done': '同步完成',
  'sync-failed': '同步失败',
  'sync-cancelled': '同步取消',
  'sync-unavailable': '永久失效',
  scheduler: '定时调度'
}

function formatLogTime(timestamp: number): string {
  const date = new Date(timestamp)
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

function formatLogCounts(entry: SyncLogEntry): string {
  if (!entry.counts) return ''
  const parts: string[] = []
  if (entry.counts.success !== undefined) parts.push(`成功 ${entry.counts.success}`)
  if (entry.counts.failed !== undefined) parts.push(`失败 ${entry.counts.failed}`)
  if (entry.counts.skipped !== undefined) parts.push(`跳过 ${entry.counts.skipped}`)
  if (entry.counts.fetched !== undefined) parts.push(`获取 ${entry.counts.fetched}`)
  if (entry.counts.total !== undefined) parts.push(`目标 ${entry.counts.total}`)
  return parts.join(' · ')
}

function formatLogTarget(entry: SyncLogEntry): string {
  if (entry.scope === 'task') {
    return `任务 · ${entry.taskName || (entry.taskId !== undefined ? `#${entry.taskId}` : '未知')}`
  }
  if (entry.scope === 'user') {
    return `作者 · ${entry.userNickname || (entry.userId !== undefined ? `#${entry.userId}` : '未知')}`
  }
  return '系统'
}

function formatLogLine(entry: SyncLogEntry): string {
  const stage = logStageLabels[entry.stage] || entry.stage
  const counts = formatLogCounts(entry)
  const level = logLevelStyle[entry.level]?.label || entry.level
  return `[${formatLogTime(entry.timestamp)}] [${formatLogTarget(entry)}] [${level}] [${stage}] ${entry.message}${counts ? `（${counts}）` : ''}`
}

export default function DownloadPage() {
  const navigate = useNavigate()
  const [tasks, setTasks] = useState<DbTaskWithUsers[]>([])
  const [users, setUsers] = useState<DbUser[]>([])
  const [open, setOpen] = useState(false)
  const [editingTask, setEditingTask] = useState<DbTaskWithUsers | null>(null)
  const [taskName, setTaskName] = useState('')
  const [selectedUserIds, setSelectedUserIds] = useState<number[]>([])
  const [concurrency, setConcurrency] = useState('3')
  const [autoSync, setAutoSync] = useState(false)
  const [syncCron, setSyncCron] = useState('')
  const [cronError, setCronError] = useState('')
  const [loading, setLoading] = useState(false)
  const [currentPage, setCurrentPage] = useState(1)
  const [startingIds, setStartingIds] = useState<Set<number>>(new Set())
  const [logs, setLogs] = useState<SyncLogEntry[]>([])
  const [logFilter, setLogFilter] = useState('all')
  const logScrollRef = useRef<HTMLDivElement | null>(null)

  const loadTasks = useCallback(async () => {
    try {
      const data = await window.api.task.getAll()
      setTasks(data)
    } catch (error) {
      toast.error(`加载任务列表失败: ${(error as Error).message}`)
    }
  }, [])

  const loadUsers = useCallback(async () => {
    try {
      const data = await window.api.user.getAll()
      setUsers(data)
    } catch (error) {
      toast.error(`加载用户列表失败: ${(error as Error).message}`)
    }
  }, [])

  useEffect(() => {
    loadTasks()
    loadUsers()
  }, [loadTasks, loadUsers])

  // 最近同步日志（含重启前保存的记录）与任务进度实时更新
  useEffect(() => {
    let cancelled = false
    window.api.syncLog
      .getRecent({ limit: LOG_DISPLAY_LIMIT })
      .then((data) => {
        if (cancelled) return
        setLogs((live) => {
          const byId = new Map([...data, ...live].map((entry) => [entry.id, entry]))
          return [...byId.values()].slice(-LOG_DISPLAY_LIMIT)
        })
      })
      .catch((error) => {
        toast.error(`加载最近日志失败: ${(error as Error).message}`)
      })
    const offLog = window.api.syncLog.onLog((entry) => {
      setLogs((prev) => {
        if (prev.some((log) => log.id === entry.id)) return prev
        return [...prev, entry].slice(-LOG_DISPLAY_LIMIT)
      })
    })
    const offProgress = window.api.download.onProgress((progress) => {
      const nextStatus =
        progress.status === 'running'
          ? 'running'
          : progress.status === 'completed'
            ? 'completed'
            : 'failed'
      setTasks((prev) =>
        prev.some((task) => task.id === progress.taskId && task.status !== nextStatus)
          ? prev.map((task) =>
              task.id === progress.taskId
                ? { ...task, status: nextStatus as DbTaskWithUsers['status'] }
                : task
            )
          : prev
      )
      if (progress.status !== 'running') {
        setStartingIds((prev) => {
          if (!prev.has(progress.taskId)) return prev
          const next = new Set(prev)
          next.delete(progress.taskId)
          return next
        })
        if (progress.status === 'completed') toast.success(progress.message)
        else if (progress.status === 'failed') toast.error(progress.message)
        void loadTasks()
      }
    })
    return () => {
      cancelled = true
      offLog()
      offProgress()
    }
  }, [loadTasks])

  const failedTasks = useMemo(() => tasks.filter((t) => t.status === 'failed'), [tasks])

  const totalPages = Math.ceil(tasks.length / PAGE_SIZE)
  // 删除任务后列表变短，当前页可能越界
  const safePage = Math.min(currentPage, Math.max(1, totalPages))
  const paginatedTasks = useMemo(() => {
    const start = (safePage - 1) * PAGE_SIZE
    return tasks.slice(start, start + PAGE_SIZE)
  }, [tasks, safePage])

  useEffect(() => {
    if (currentPage !== safePage) setCurrentPage(safePage)
  }, [currentPage, safePage])

  const taskFilterOptions = useMemo(() => {
    const map = new Map<number, string>()
    for (const task of tasks) map.set(task.id, task.name)
    for (const log of logs) {
      if (log.scope === 'task' && log.taskId !== undefined && !map.has(log.taskId)) {
        map.set(log.taskId, log.taskName || `任务 #${log.taskId}`)
      }
    }
    return Array.from(map, ([id, name]) => ({ id, name }))
  }, [tasks, logs])

  const visibleLogs = useMemo(() => {
    if (logFilter === 'all') return logs
    if (logFilter === 'user') return logs.filter((log) => log.scope === 'user')
    if (logFilter.startsWith('task:')) {
      const taskId = Number(logFilter.slice('task:'.length))
      return logs.filter((log) => log.scope === 'task' && log.taskId === taskId)
    }
    return logs
  }, [logs, logFilter])

  // 新日志到达时滚到底部
  useEffect(() => {
    const el = logScrollRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [visibleLogs])

  const handleCopyLogs = async (): Promise<void> => {
    if (visibleLogs.length === 0) {
      toast.info('当前没有可复制的日志')
      return
    }
    const text = visibleLogs.map(formatLogLine).join('\n')
    try {
      await navigator.clipboard.writeText(text)
      toast.success(`已复制 ${visibleLogs.length} 条日志`)
    } catch {
      try {
        const textarea = document.createElement('textarea')
        textarea.value = text
        textarea.style.position = 'fixed'
        textarea.style.opacity = '0'
        document.body.appendChild(textarea)
        textarea.select()
        const ok = document.execCommand('copy')
        document.body.removeChild(textarea)
        if (!ok) throw new Error('copy failed')
        toast.success(`已复制 ${visibleLogs.length} 条日志`)
      } catch {
        toast.error('复制失败，请手动选择日志文本')
      }
    }
  }

  // 只清空界面显示，不动任务、定时设置与已持久化的最近记录
  const handleClearLogDisplay = (): void => {
    setLogs([])
    toast.success('已清空日志显示（不影响任务与已保存记录）')
  }

  const generateTaskName = (userIds: number[]) => {
    if (userIds.length === 0) return ''
    const selectedUsers = users.filter((u) => userIds.includes(u.id))
    const date = new Date().toLocaleDateString('zh-CN', { month: '2-digit', day: '2-digit' })
    if (selectedUsers.length === 1) {
      return `${selectedUsers[0].nickname} - ${date}`
    }
    return `${selectedUsers[0].nickname} 等${selectedUsers.length}人 - ${date}`
  }

  const handleOpenAdd = () => {
    setEditingTask(null)
    setTaskName('')
    setSelectedUserIds([])
    setConcurrency('3')
    setAutoSync(false)
    setSyncCron('')
    setCronError('')
    setOpen(true)
  }

  const handleOpenEdit = (task: DbTaskWithUsers) => {
    setEditingTask(task)
    setTaskName(task.name)
    setSelectedUserIds(task.users.map((u) => u.id))
    setConcurrency(String(task.concurrency))
    setAutoSync(Boolean(task.auto_sync))
    setSyncCron(task.sync_cron || '')
    setCronError('')
    setOpen(true)
  }

  const handleUserToggle = (userId: number) => {
    setSelectedUserIds((prev) => {
      const next = prev.includes(userId) ? prev.filter((id) => id !== userId) : [...prev, userId]
      if (!editingTask) {
        setTaskName(generateTaskName(next))
      }
      return next
    })
  }

  const handleSelectAll = () => {
    if (selectedUserIds.length === users.length) {
      setSelectedUserIds([])
      if (!editingTask) setTaskName('')
    } else {
      const allIds = users.map((u) => u.id)
      setSelectedUserIds(allIds)
      if (!editingTask) setTaskName(generateTaskName(allIds))
    }
  }

  const validateCron = async (expression: string): Promise<boolean> => {
    if (!expression.trim()) return true
    return await window.api.sync.validateCron(expression)
  }

  const handleSave = async () => {
    if (!taskName.trim()) {
      toast.error('请输入任务名称')
      return
    }
    if (selectedUserIds.length === 0) {
      toast.error('请选择至少一个用户')
      return
    }

    setLoading(true)
    const concurrencyNum = parseInt(concurrency) || 3
    try {
      if (autoSync && syncCron) {
        const valid = await validateCron(syncCron)
        if (!valid) {
          setCronError('无效的 cron 表达式')
          toast.error('无效的 cron 表达式')
          return
        }
      }

      if (editingTask) {
        await window.api.task.update(editingTask.id, {
          name: taskName.trim(),
          concurrency: concurrencyNum,
          auto_sync: autoSync,
          sync_cron: syncCron.trim()
        })
        await window.api.task.updateUsers(editingTask.id, selectedUserIds)
        toast.success('任务已更新')
      } else {
        await window.api.task.create({
          name: taskName.trim(),
          user_ids: selectedUserIds,
          concurrency: concurrencyNum,
          auto_sync: autoSync,
          sync_cron: syncCron.trim()
        })
        toast.success('任务已创建')
      }
      setOpen(false)
      loadTasks()
    } catch {
      toast.error(editingTask ? '更新失败' : '创建失败')
    } finally {
      setLoading(false)
    }
  }

  const handleDelete = async (id: number) => {
    try {
      await window.api.task.delete(id)
      toast.success('任务已删除')
      loadTasks()
    } catch {
      toast.error('删除失败')
    }
  }

  const handleStartTask = (task: DbTaskWithUsers, fullSync = false): void => {
    if (task.status === 'running' || startingIds.has(task.id)) return
    setStartingIds((prev) => new Set(prev).add(task.id))
    // 立即执行沿用任务当前的范围与配置，不修改 auto_sync / sync_cron
    void window.api.download
      .start(task.id, { fullSync })
      .catch((error) => {
        const message = (error as Error).message || '启动任务失败'
        if (message.includes('正在执行中')) {
          toast.info('任务正在执行中，未重复启动')
        } else {
          toast.error(message, { id: `task-start-error-${message}` })
        }
        void loadTasks()
      })
      .finally(() => {
        setStartingIds((prev) => {
          if (!prev.has(task.id)) return prev
          const next = new Set(prev)
          next.delete(task.id)
          return next
        })
      })
  }

  const handleStopTask = async (task: DbTaskWithUsers): Promise<void> => {
    try {
      await window.api.download.stop(task.id)
      toast.info('正在停止下载...')
    } catch (error) {
      toast.error(`停止下载失败: ${(error as Error).message}`)
    }
  }

  const handleRetryAllFailed = (): void => {
    const targets = failedTasks.filter((t) => !startingIds.has(t.id))
    if (targets.length === 0) return
    for (const task of targets) {
      handleStartTask(task)
    }
  }

  return (
    <Page>
      <PageHeader
        title="视频下载"
        actions={
          <Button onClick={handleOpenAdd} className="bg-[#0A84FF] hover:bg-[#0A84FF]/90 text-white">
            <Plus className="h-4 w-4 mr-2" />
            添加任务
          </Button>
        }
      />

      <PageBody>
        {/* Task List Card */}
        <div className="bg-white rounded-2xl border border-[#E5E5E7] shadow-sm overflow-hidden">
          {/* List Header */}
          <div className="h-14 flex items-center justify-between px-5 border-b border-[#E5E5E7]">
            <div className="flex items-center gap-3">
              <span className="text-base font-semibold text-[#1D1D1F]">任务列表</span>
              <span className="text-[13px] text-[#A1A1A6]">({tasks.length})</span>
            </div>
            {failedTasks.length > 0 && (
              <Button
                variant="outline"
                size="sm"
                onClick={handleRetryAllFailed}
                className="h-8 border-[#E5E5E7] text-[#1D1D1F] hover:bg-[#F2F2F4]"
              >
                <RotateCw className="h-3.5 w-3.5 mr-1.5" />
                重试失败 ({failedTasks.length})
              </Button>
            )}
          </div>

          {/* Table Header */}
          <div className="h-12 flex items-center px-5 bg-[#F5F5F7] text-[12px] font-semibold text-[#6E6E73] uppercase tracking-wide">
            <div className="w-[260px]">任务名称</div>
            <div className="flex-1">用户</div>
            <div className="w-24 text-center">状态</div>
            <div className="w-32 text-center">定时同步</div>
            <div className="w-32 text-center">创建时间</div>
            <div className="w-52 text-right">操作</div>
          </div>

          {/* Table Body */}
          {paginatedTasks.length === 0 ? (
            <div className="py-20 flex flex-col items-center justify-center text-[#6E6E73]">
              <div className="h-16 w-16 rounded-full bg-[#F2F2F4] flex items-center justify-center mb-4">
                <Download className="h-8 w-8 text-[#A1A1A6]" />
              </div>
              <p className="text-base font-medium">暂无任务</p>
              <p className="text-sm mt-1 text-[#A1A1A6]">点击上方"添加任务"按钮开始</p>
            </div>
          ) : (
            paginatedTasks.map((task) => {
              const status = statusConfig[task.status]
              const StatusIcon = status.icon
              return (
                <div
                  key={task.id}
                  className="h-[68px] flex items-center px-5 border-b border-[#E5E5E7] hover:bg-[#F2F2F4]/50 transition-colors group"
                >
                  <div className="w-[260px] flex items-center gap-3">
                    <FileText className="h-5 w-5 text-[#A1A1A6]" />
                    <span className="font-medium text-[#1D1D1F] truncate">{task.name}</span>
                  </div>
                  <div className="flex-1 flex items-center gap-2">
                    <div className="flex -space-x-2">
                      {task.users.slice(0, 3).map((user) => (
                        <Avatar key={user.id} className="h-7 w-7 border-2 border-white">
                          <AvatarImage src={getAvatarUrl(user)} />
                          <AvatarFallback className="text-xs bg-[#E8F0FE] text-[#0A84FF]">
                            {user.nickname?.charAt(0) || 'U'}
                          </AvatarFallback>
                        </Avatar>
                      ))}
                    </div>
                    {task.users.length > 3 && (
                      <span className="text-xs text-[#A1A1A6]">+{task.users.length - 3}</span>
                    )}
                    <span className="text-sm text-[#6E6E73] ml-1">{task.users.length} 人</span>
                  </div>
                  <div className="w-24 flex justify-center">
                    <Badge className={`gap-1 ${status.bg} ${status.color} border-0`}>
                      <StatusIcon
                        className={`h-3 w-3 ${task.status === 'running' ? 'animate-spin' : ''}`}
                      />
                      {status.label}
                    </Badge>
                  </div>
                  <div className="w-32 flex flex-col items-center gap-0.5">
                    {task.auto_sync && task.sync_cron ? (
                      <>
                        <Badge
                          variant="outline"
                          className="gap-1 text-xs border-green-500 text-green-600"
                        >
                          <Timer className="h-3 w-3" />
                          已开启
                        </Badge>
                        <span className="text-xs text-[#A1A1A6] font-mono">{task.sync_cron}</span>
                      </>
                    ) : (
                      <span className="text-xs text-[#A1A1A6]">未设置</span>
                    )}
                  </div>
                  <div className="w-32 text-center text-sm text-[#6E6E73]">
                    {formatUnixTime(task.created_at)}
                  </div>
                  <div
                    className={`w-52 flex items-center justify-end gap-1 transition-opacity ${
                      task.status === 'failed' || task.status === 'running'
                        ? 'opacity-100'
                        : 'opacity-60 group-hover:opacity-100'
                    }`}
                  >
                    {task.status === 'running' ? (
                      <Button
                        variant="ghost"
                        size="icon"
                        className="h-8 w-8 text-[#0A84FF] hover:bg-[#E8F0FE] hover:text-[#0A84FF]"
                        onClick={() => handleStopTask(task)}
                        title="停止下载"
                      >
                        <Square className="h-3.5 w-3.5" />
                      </Button>
                    ) : task.status === 'failed' ? (
                      <Button
                        variant="ghost"
                        size="sm"
                        className="h-8 px-2 text-xs text-[#0A84FF] hover:bg-[#E8F0FE] hover:text-[#0A84FF]"
                        onClick={() => handleStartTask(task)}
                        disabled={startingIds.has(task.id)}
                        title="重试任务"
                      >
                        <RotateCw
                          className={`h-3.5 w-3.5 mr-1 ${startingIds.has(task.id) ? 'animate-spin' : ''}`}
                        />
                        重试
                      </Button>
                    ) : (
                      <Button
                        variant="ghost"
                        size="icon"
                        className="h-8 w-8 text-[#6E6E73] hover:text-[#0A84FF]"
                        onClick={() => handleStartTask(task)}
                        disabled={startingIds.has(task.id)}
                        title="立即执行一次（沿用当前范围与配置，不改变定时与启用状态）"
                        aria-label={`立即执行一次：${task.name}`}
                      >
                        {startingIds.has(task.id) ? (
                          <Loader2 className="h-4 w-4 animate-spin" />
                        ) : (
                          <Play className="h-4 w-4" />
                        )}
                      </Button>
                    )}
                    {task.status !== 'running' && (
                      <Button
                        variant="ghost"
                        size="icon"
                        className="h-8 w-8 text-[#6E6E73] hover:text-[#0A84FF]"
                        onClick={() => handleStartTask(task, true)}
                        disabled={startingIds.has(task.id)}
                        title="全量执行一次（忽略增量边界，沿用当前范围与配置，不改变定时与启用状态）"
                        aria-label={`全量执行一次：${task.name}`}
                      >
                        {startingIds.has(task.id) ? (
                          <Loader2 className="h-4 w-4 animate-spin" />
                        ) : (
                          <RotateCcw className="h-4 w-4" />
                        )}
                      </Button>
                    )}
                    <Button
                      variant="ghost"
                      size="icon"
                      className="h-8 w-8 text-[#6E6E73] hover:text-[#1D1D1F]"
                      onClick={() => navigate(`/tasks/${task.id}`)}
                      title="查看详情"
                    >
                      <FileText className="h-4 w-4" />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon"
                      className="h-8 w-8 text-[#6E6E73] hover:text-[#1D1D1F]"
                      onClick={() => handleOpenEdit(task)}
                      title="编辑任务"
                    >
                      <Pencil className="h-4 w-4" />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon"
                      className="h-8 w-8 text-[#6E6E73] hover:text-[#0A84FF]"
                      onClick={() => handleDelete(task.id)}
                      title="删除任务"
                    >
                      <Trash2 className="h-4 w-4" />
                    </Button>
                  </div>
                </div>
              )
            })
          )}

          {/* Pagination */}
          {tasks.length > PAGE_SIZE && (
            <div className="h-14 flex items-center justify-between px-5 border-t border-[#E5E5E7]">
              <span className="text-sm text-[#6E6E73]">
                第 {safePage} / {totalPages} 页，共 {tasks.length} 条
              </span>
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
                  disabled={safePage >= totalPages}
                  className="border-[#E5E5E7]"
                >
                  下一页
                  <ChevronRight className="h-4 w-4" />
                </Button>
              </div>
            </div>
          )}
        </div>

        {/* 实时同步日志：列表下滚动显示，按任务筛选 / 复制 / 只清空显示 */}
        <div className="bg-white rounded-2xl border border-[#E5E5E7] shadow-sm overflow-hidden">
          <div className="min-h-14 flex flex-wrap items-center justify-between gap-2 px-5 py-2 border-b border-[#E5E5E7]">
            <div className="flex items-center gap-3">
              <span className="text-base font-semibold text-[#1D1D1F]">同步日志</span>
              <span className="text-[13px] text-[#A1A1A6]">({visibleLogs.length})</span>
              <span className="text-xs text-[#A1A1A6]">实时滚动，保留最近记录</span>
            </div>
            <div className="flex items-center gap-2">
              <select
                value={logFilter}
                onChange={(event) => setLogFilter(event.target.value)}
                aria-label="按任务筛选日志"
                className="h-9 rounded-lg border border-[#E5E5E7] bg-white px-3 text-sm text-[#1D1D1F] outline-none focus:border-[#0A84FF]"
              >
                <option value="all">全部任务</option>
                <option value="user">作者同步</option>
                {taskFilterOptions.map((task) => (
                  <option key={task.id} value={`task:${task.id}`}>
                    {task.name}
                  </option>
                ))}
              </select>
              <Button
                variant="outline"
                size="sm"
                onClick={() => void handleCopyLogs()}
                disabled={visibleLogs.length === 0}
                className="h-9 border-[#E5E5E7]"
                aria-label="复制当前显示的日志"
              >
                <Copy className="h-4 w-4 mr-1.5" />
                复制
              </Button>
              <Button
                variant="outline"
                size="sm"
                onClick={handleClearLogDisplay}
                disabled={logs.length === 0}
                title="只清空当前显示，不影响任务与已保存记录"
                className="h-9 border-[#E5E5E7]"
                aria-label="清空日志显示"
              >
                <Eraser className="h-4 w-4 mr-1.5" />
                清空显示
              </Button>
            </div>
          </div>
          <div
            ref={logScrollRef}
            className="h-72 overflow-y-auto bg-[#FAFAFC] px-4 py-3 font-mono text-xs leading-6"
            aria-label="同步日志列表"
          >
            {visibleLogs.length === 0 ? (
              <div className="h-full flex items-center justify-center text-[#A1A1A6]">暂无日志</div>
            ) : (
              visibleLogs.map((entry) => {
                const style = logLevelStyle[entry.level] || logLevelStyle.info
                const counts = formatLogCounts(entry)
                return (
                  <div
                    key={entry.id}
                    className={`flex items-start gap-2 rounded px-1 py-0.5 ${style.row}`}
                  >
                    <span className="shrink-0 text-[#A1A1A6]">
                      {formatLogTime(entry.timestamp)}
                    </span>
                    <span
                      className={`shrink-0 rounded px-1 text-[11px] font-sans font-medium ${style.badge}`}
                    >
                      {style.label}
                    </span>
                    <span className="shrink-0">[{formatLogTarget(entry)}]</span>
                    <span className="shrink-0 font-medium">
                      {logStageLabels[entry.stage] || entry.stage}
                    </span>
                    <span className="min-w-0 break-all">{entry.message}</span>
                    {counts && <span className="shrink-0 text-[#6E6E73]">（{counts}）</span>}
                  </div>
                )
              })
            )}
          </div>
        </div>
      </PageBody>

      {/* Add/Edit Task Dialog */}
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-[520px] p-0 overflow-hidden" showCloseButton={false}>
          <div className="h-[60px] flex items-center justify-between px-6 border-b border-[#E5E5E7]">
            <h2 className="text-lg font-semibold text-[#1D1D1F]">
              {editingTask ? '编辑任务' : '添加下载任务'}
            </h2>
            <button
              onClick={() => setOpen(false)}
              className="h-8 w-8 flex items-center justify-center rounded-lg hover:bg-[#F2F2F4] transition-colors"
            >
              <X className="h-5 w-5 text-[#A1A1A6]" />
            </button>
          </div>

          <div className="p-6 space-y-5">
            <div className="grid grid-cols-2 gap-4">
              <div className="space-y-2">
                <Label className="text-sm font-medium text-[#1D1D1F]">任务名称</Label>
                <Input
                  value={taskName}
                  onChange={(e) => setTaskName(e.target.value)}
                  placeholder="输入任务名称..."
                  disabled={loading}
                  className="h-10 border-[#E5E5E7]"
                />
              </div>
              <div className="space-y-2">
                <Label className="text-sm font-medium text-[#1D1D1F]">并发数</Label>
                <Input
                  type="number"
                  min="1"
                  max="10"
                  value={concurrency}
                  onChange={(e) => setConcurrency(e.target.value)}
                  placeholder="3"
                  disabled={loading}
                  className="h-10 border-[#E5E5E7]"
                />
                <p className="text-xs text-[#A1A1A6]">同时下载的用户数</p>
              </div>
            </div>

            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <Label className="text-sm font-medium text-[#1D1D1F]">选择用户</Label>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={handleSelectAll}
                  disabled={loading}
                  className="text-[#6E6E73] hover:text-[#1D1D1F]"
                >
                  {selectedUserIds.length === users.length ? '取消全选' : '全选'}
                </Button>
              </div>
              <ScrollArea className="h-48 rounded-lg border border-[#E5E5E7]">
                <div className="p-2 space-y-1">
                  {users.length === 0 ? (
                    <div className="flex flex-col items-center justify-center py-8 text-[#6E6E73]">
                      <p className="text-sm">暂无用户</p>
                      <p className="text-xs mt-1 text-[#A1A1A6]">请先在创作者中添加用户</p>
                    </div>
                  ) : (
                    users.map((user) => (
                      <div
                        key={user.id}
                        className="flex items-center gap-3 p-2 rounded-lg hover:bg-[#F2F2F4] transition-colors cursor-pointer"
                        onClick={() => handleUserToggle(user.id)}
                      >
                        <Checkbox
                          checked={selectedUserIds.includes(user.id)}
                          onCheckedChange={() => handleUserToggle(user.id)}
                          disabled={loading}
                        />
                        <Avatar className="h-8 w-8">
                          <AvatarImage src={getAvatarUrl(user)} />
                          <AvatarFallback className="bg-[#E8F0FE] text-[#0A84FF]">
                            {user.nickname?.charAt(0) || 'U'}
                          </AvatarFallback>
                        </Avatar>
                        <div className="flex-1 min-w-0">
                          <p className="font-medium text-[#1D1D1F] truncate text-sm">
                            {user.nickname}
                          </p>
                          <p className="text-xs text-[#A1A1A6]">{user.aweme_count} 个视频</p>
                        </div>
                      </div>
                    ))
                  )}
                </div>
              </ScrollArea>
              <p className="text-xs text-[#A1A1A6]">已选择 {selectedUserIds.length} 个用户</p>
            </div>

            <div className="p-4 rounded-lg border border-[#E5E5E7] bg-[#F2F2F4]/50 space-y-4">
              <div className="flex items-center justify-between">
                <div>
                  <Label className="text-sm font-medium text-[#1D1D1F]">定时同步</Label>
                  <p className="text-xs text-[#A1A1A6]">按设定时间自动执行下载任务</p>
                </div>
                <Switch checked={autoSync} onCheckedChange={setAutoSync} disabled={loading} />
              </div>
              {autoSync && (
                <div className="space-y-2 pt-3 border-t border-[#E5E5E7]">
                  <Label className="text-sm font-medium text-[#1D1D1F]">Cron 表达式</Label>
                  <Input
                    value={syncCron}
                    onChange={(e) => {
                      setSyncCron(e.target.value)
                      setCronError('')
                    }}
                    placeholder="0 2 * * *"
                    disabled={loading}
                    className={`h-10 border-[#E5E5E7] ${cronError ? 'border-red-500' : ''}`}
                  />
                  {cronError && <p className="text-xs text-red-500">{cronError}</p>}
                  <div className="text-xs text-[#A1A1A6] space-y-1">
                    <p>常用示例:</p>
                    <p className="font-mono">0 2 * * * - 每天凌晨 2:00</p>
                    <p className="font-mono">0 */6 * * * - 每 6 小时</p>
                  </div>
                </div>
              )}
            </div>
          </div>

          <DialogFooter className="h-[72px] flex items-center justify-end gap-3 px-6 border-t border-[#E5E5E7]">
            <Button
              variant="outline"
              onClick={() => setOpen(false)}
              disabled={loading}
              className="h-10 px-5 border-[#E5E5E7]"
            >
              取消
            </Button>
            <Button
              onClick={handleSave}
              disabled={loading || !taskName.trim() || selectedUserIds.length === 0}
              className="h-10 px-5 bg-[#0A84FF] hover:bg-[#0A84FF]/90 text-white"
            >
              {loading ? (
                <>
                  <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                  保存中...
                </>
              ) : (
                <>
                  <Plus className="h-4 w-4 mr-2" />
                  {editingTask ? '保存' : '创建'}
                </>
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Page>
  )
}
