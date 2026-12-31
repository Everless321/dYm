import { Page, PageBody } from '@/components/layout/Page'
import { PageHeader } from '@/components/layout/PageHeader'
import { useState, useEffect } from 'react'
import { toast } from 'sonner'
import { AlertCircle, Info, AlertTriangle, Trash2, Clock, User, ListTodo } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { formatMillisTime } from '@/lib/format'

type LogFilter = 'all' | 'user' | 'task' | 'system'

const LOGS_PAGE_SIZE = 50
const MAX_LOGS = 500

function schedulerLogKey(log: SchedulerLog): string {
  return log.id ?? `${log.timestamp}-${log.type}-${log.targetName ?? ''}-${log.message}`
}

/** 按 id 合并去重并按时间倒序截断，避免历史接口与实时推送把同一条显示两次 */
function mergeSchedulerLogs(...groups: SchedulerLog[][]): SchedulerLog[] {
  const byKey = new Map<string, SchedulerLog>()
  for (const group of groups) {
    for (const log of group) {
      const key = schedulerLogKey(log)
      if (!byKey.has(key)) byKey.set(key, log)
    }
  }
  return [...byKey.values()].sort((a, b) => b.timestamp - a.timestamp).slice(0, MAX_LOGS)
}

export default function LogsPage() {
  const [logs, setLogs] = useState<SchedulerLog[]>([])
  const [filter, setFilter] = useState<LogFilter>('all')
  const [visibleCount, setVisibleCount] = useState(LOGS_PAGE_SIZE)

  useEffect(() => {
    let cancelled = false
    // 加载历史日志（与实时日志按 id 合并去重，避免同一条显示两次）
    window.api.scheduler
      .getLogs()
      .then((data) => {
        if (cancelled) return
        setLogs((live) => mergeSchedulerLogs(data, live))
      })
      .catch((error) => {
        toast.error(`加载日志失败: ${(error as Error).message}`)
      })
    // 监听新日志
    const unsubscribe = window.api.scheduler.onLog((log) => {
      setLogs((prev) => mergeSchedulerLogs([log], prev))
    })
    return () => {
      cancelled = true
      unsubscribe()
    }
  }, [])

  // 切换筛选时重置可见条数
  useEffect(() => {
    setVisibleCount(LOGS_PAGE_SIZE)
  }, [filter])

  const filteredLogs = filter === 'all' ? logs : logs.filter((log) => log.type === filter)
  const visibleLogs = filteredLogs.slice(0, visibleCount)
  const hasMore = filteredLogs.length > visibleCount

  const getLevelIcon = (level: SchedulerLog['level']) => {
    switch (level) {
      case 'error':
        return <AlertCircle className="h-4 w-4 text-red-500" />
      case 'warn':
        return <AlertTriangle className="h-4 w-4 text-amber-500" />
      default:
        return <Info className="h-4 w-4 text-blue-500" />
    }
  }

  const getTypeIcon = (type: SchedulerLog['type']) => {
    switch (type) {
      case 'user':
        return <User className="h-3.5 w-3.5" />
      case 'task':
        return <ListTodo className="h-3.5 w-3.5" />
      default:
        return <Clock className="h-3.5 w-3.5" />
    }
  }

  const getTypeBadge = (type: SchedulerLog['type']) => {
    const config = {
      user: { label: '用户同步', bg: 'bg-blue-50', text: 'text-blue-600' },
      task: { label: '任务下载', bg: 'bg-purple-50', text: 'text-purple-600' },
      system: { label: '系统', bg: 'bg-gray-100', text: 'text-gray-600' }
    }
    const c = config[type]
    return (
      <span
        className={`inline-flex items-center gap-1 px-2 py-0.5 rounded text-xs font-medium ${c.bg} ${c.text}`}
      >
        {getTypeIcon(type)}
        {c.label}
      </span>
    )
  }

  return (
    <Page>
      <PageHeader
        title="自动同步日志"
        meta={`(${filteredLogs.length})`}
        actions={
          <Button
            variant="outline"
            size="sm"
            onClick={async () => {
              try {
                await window.api.scheduler.clearLogs()
                setLogs([])
              } catch (error) {
                toast.error(`清空日志失败: ${(error as Error).message}`)
              }
            }}
            disabled={logs.length === 0}
            className="border-[#E5E5E7] text-[#6E6E73]"
          >
            <Trash2 className="h-4 w-4 mr-2" />
            清空日志
          </Button>
        }
      />

      <PageBody fill>
        <div className="h-full bg-white rounded-2xl border border-[#E5E5E7] shadow-sm flex flex-col overflow-hidden">
          {/* Filter Tabs */}
          <div className="h-12 flex items-center gap-2 px-5 border-b border-[#E5E5E7]">
            {[
              { key: 'all', label: '全部' },
              { key: 'user', label: '用户同步' },
              { key: 'task', label: '任务下载' },
              { key: 'system', label: '系统' }
            ].map((item) => (
              <button
                key={item.key}
                onClick={() => setFilter(item.key as LogFilter)}
                className={`h-9 px-4 rounded-full text-sm transition-colors ${
                  filter === item.key
                    ? 'bg-[#E8F0FE] text-[#0A84FF] font-medium'
                    : 'text-[#6E6E73] hover:bg-[#F2F2F4]'
                }`}
              >
                {item.label}
              </button>
            ))}
          </div>

          {/* Logs List */}
          <div className="flex-1 overflow-auto">
            {filteredLogs.length === 0 ? (
              <div className="h-full flex flex-col items-center justify-center text-center">
                <div className="h-16 w-16 rounded-full bg-[#F2F2F4] flex items-center justify-center mb-4">
                  <Clock className="h-8 w-8 text-[#A1A1A6]" />
                </div>
                <p className="text-base font-medium text-[#1D1D1F]">暂无日志</p>
                <p className="text-sm text-[#6E6E73] mt-1">启用自动同步后，执行日志将显示在这里</p>
              </div>
            ) : (
              <div className="divide-y divide-[#E5E5E7]">
                {visibleLogs.map((log) => (
                  <div
                    key={schedulerLogKey(log)}
                    className="flex items-start gap-4 px-5 py-3 hover:bg-[#F2F2F4]/50 transition-colors"
                  >
                    <div className="flex-shrink-0 mt-0.5">{getLevelIcon(log.level)}</div>
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="text-sm text-[#1D1D1F]">{log.message}</span>
                        {log.targetName && (
                          <span className="text-xs text-[#6E6E73] bg-[#F2F2F4] px-2 py-0.5 rounded font-medium">
                            {log.targetName}
                          </span>
                        )}
                      </div>
                      <div className="flex items-center gap-3 mt-1">
                        <span className="text-xs text-[#A1A1A6]">
                          {formatMillisTime(log.timestamp, { seconds: true })}
                        </span>
                        {getTypeBadge(log.type)}
                      </div>
                    </div>
                  </div>
                ))}
                {hasMore && (
                  <div className="flex items-center justify-center py-4">
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => setVisibleCount((c) => c + LOGS_PAGE_SIZE)}
                      className="border-[#E5E5E7] text-[#6E6E73]"
                    >
                      显示更多（剩余 {filteredLogs.length - visibleCount}）
                    </Button>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      </PageBody>
    </Page>
  )
}
