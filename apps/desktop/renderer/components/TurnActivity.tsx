import { useEffect, useState, type ReactNode } from 'react'
import type { SessionEvent } from '@lcode/session'
import type { ActivityGroup, ActivityPhase } from '../store/turnActivity.ts'
import { t } from '../i18n/index.ts'
import { Glyph } from './WorkspaceArt.tsx'

const icons = { explore: 'search', edit: 'edit', check: 'review', command: 'build' } as const

function summary(group: ActivityGroup) {
  const n = group.calls.length
  switch (group.kind) {
    case 'explore': return [
      group.files.size ? t('已查阅 {n} 个文件', { n: group.files.size }) : '',
      group.searches ? t('搜索 {n} 次', { n: group.searches }) : '',
    ].filter(Boolean).join(' · ')
    case 'edit': return t('已修改 {n} 个文件', { n: group.files.size })
    case 'check': return t('已执行 {n} 条检查命令', { n })
    case 'command': return t('已执行 {n} 条命令', { n })
  }
}

export function ActivitySummary({ group, renderCall }: {
  group: ActivityGroup
  renderCall: (call: SessionEvent<'tool/call'>) => ReactNode
}) {
  const [open, setOpen] = useState(false)
  return (
    <div className="turn-activity">
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="turn-summary">
        <Glyph name={icons[group.kind]} size={15} />
        <span>{summary(group)}</span>
        <Glyph name="chevron" size={13} />
      </button>
      {open && <div className="turn-process">{group.calls.map(renderCall)}</div>}
    </div>
  )
}

const labels = {
  waiting: '等待模型回复', analysis: '正在分析', approval: '等待你的确认',
  explore: '正在查阅项目代码', edit: '正在修改文件', check: '正在运行检查',
  command: '正在执行命令', tool: '正在执行操作',
} as const

/** 只让计时器所在行重绘，避免每秒重算整段会话。 */
export function LiveActivity({ phase, since }: { phase: ActivityPhase; since: number }) {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [])
  const elapsed = Math.max(0, Math.floor((now - since) / 1000))
  return (
    <div className="turn-live" data-phase={phase}>
      <span className="turn-dot" aria-hidden="true" />
      <span role="status">{t(labels[phase])}</span>
      {elapsed >= 3 && <span className="turn-elapsed">{t('已用时 {n} 秒', { n: elapsed })}</span>}
    </div>
  )
}
