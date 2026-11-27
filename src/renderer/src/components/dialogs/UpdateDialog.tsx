import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter
} from '../ui/dialog'
import { Button } from '../ui/button'
import { Progress } from '../ui/progress'

const IGNORED_KEY = 'update_ignored_version'
// 启动后稍等再查，别和首屏加载抢网络
const CHECK_DELAY_MS = 3000

/** GitHub Release 的说明是 HTML，转成纯文本显示，不插入页面 */
function notesText(notes: unknown): string {
  if (typeof notes !== 'string' || !notes.trim()) return ''
  const html = notes.replace(/<li[^>]*>/gi, '$&· ').replace(/<\/(p|li|h\d)>|<br\s*\/?>/gi, '$&\n')
  const text = new DOMParser().parseFromString(html, 'text/html').body.textContent ?? ''
  return text.replace(/\n{3,}/g, '\n\n').trim()
}

/** 启动时检查一次更新，有新版本就弹窗：下载 / 稍后（下次启动再提醒）/ 忽略该版本 */
export function UpdateDialog(): React.JSX.Element {
  const [info, setInfo] = useState<UpdateInfo | null>(null)
  const [open, setOpen] = useState(false)
  const [phase, setPhase] = useState<'ask' | 'downloading' | 'downloaded'>('ask')
  const [progress, setProgress] = useState(0)

  useEffect(() => {
    const timer = setTimeout(async () => {
      try {
        // 开发环境会直接抛错，静默跳过
        const latest = await window.api.updater.check()
        if (!latest) return
        if ((await window.api.settings.get(IGNORED_KEY)) === latest.version) return
        setInfo(latest)
        setOpen(true)
      } catch {
        // 启动时的自动检查失败不打扰用户，手动检查在「设置 → 关于」
      }
    }, CHECK_DELAY_MS)
    return () => clearTimeout(timer)
  }, [])

  useEffect(
    () =>
      window.api.updater.onStatus((s) => {
        if (s.status === 'downloading') setProgress(s.progress ?? 0)
        else if (s.status === 'downloaded') setPhase('downloaded')
        else if (s.status === 'error') setPhase((p) => (p === 'downloading' ? 'ask' : p))
      }),
    []
  )

  if (!info) return <></>

  const download = async (): Promise<void> => {
    setPhase('downloading')
    setProgress(0)
    try {
      await window.api.updater.download()
    } catch (error) {
      setPhase('ask')
      toast.error(`下载更新失败: ${(error as Error).message}`)
    }
  }

  const ignore = async (): Promise<void> => {
    await window.api.settings.set(IGNORED_KEY, info.version)
    setOpen(false)
  }

  const notes = notesText(info.releaseNotes)

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent className="sm:max-w-[480px]">
        <DialogHeader>
          <DialogTitle>发现新版本 v{info.version}</DialogTitle>
          <DialogDescription className="pt-1">
            {phase === 'downloaded' ? '新版本已下载好，重启后完成安装。' : '更新内容：'}
          </DialogDescription>
        </DialogHeader>

        {phase !== 'downloaded' && (
          <div className="max-h-[50vh] overflow-y-auto whitespace-pre-wrap rounded-lg bg-[#F5F5F7] p-3 text-sm leading-relaxed text-[#3A3A3C]">
            {notes || '这个版本没有填写更新说明。'}
          </div>
        )}

        {phase === 'downloading' && (
          <div className="space-y-1">
            <Progress value={progress} />
            <p className="text-xs text-[#86868B]">下载中 {Math.round(progress)}%</p>
          </div>
        )}

        <DialogFooter className="gap-2 sm:justify-between sm:gap-2">
          {phase === 'ask' && (
            <>
              <Button variant="ghost" className="text-[#8E8E93]" onClick={ignore}>
                忽略该版本
              </Button>
              <div className="flex gap-2">
                <Button variant="outline" onClick={() => setOpen(false)}>
                  稍后
                </Button>
                <Button onClick={download}>下载更新</Button>
              </div>
            </>
          )}
          {phase === 'downloading' && (
            <Button variant="outline" className="sm:ml-auto" onClick={() => setOpen(false)}>
              后台下载
            </Button>
          )}
          {phase === 'downloaded' && (
            <>
              <Button variant="ghost" className="text-[#8E8E93]" onClick={() => setOpen(false)}>
                退出时再安装
              </Button>
              <Button onClick={() => window.api.updater.install()}>立即重启安装</Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
