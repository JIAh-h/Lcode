import { useEffect, useRef } from 'react'
import type { TaskProgress, WorkerCheck } from '@lcode/session'
import { deriveDeliverables } from '@lcode/session'
import { t } from '../i18n/index.ts'

const STATUS_LABELS: Record<TaskProgress['status'], string> = {
  running: '任务进行中',
  blocked: '任务受阻',
  passed: '验收通过',
  failed: '验收未通过',
  unverified: '执行结束，待验收',
  interrupted: '已中断，待核实',
}

const PHASE_LABELS = { planning: '分析与规划', executing: '执行中', verifying: '验证中', repairing: '修复中' } as const

const CHECK_LABELS: Record<WorkerCheck['kind'], string> = {
  fileExists: '文件存在',
  fileChanged: '文件已变更',
  fileContains: '文件包含文本',
  changesWithin: '文件变更范围',
  commandSucceeded: '命令退出码为零',
}

const STEP_LABELS = {
  pending: '未开始',
  'in-progress': '进行中',
  done: '已完成',
} as const

export function taskCanContinue(task: TaskProgress | undefined): boolean {
  return task !== undefined && task.goal.trim() !== '' && task.status !== 'running' && task.status !== 'passed'
}

function TaskNotes({ title, notes, translate = false }: {
  readonly title: string
  readonly notes: readonly string[]
  readonly translate?: boolean
}) {
  if (notes.length === 0) return null
  return (
    <section>
      <h4>{t(title)}</h4>
      <ul>{notes.map((note, index) => <li key={index}>{translate ? t(note) : note}</li>)}</ul>
    </section>
  )
}

export function TaskProgressCard({ task, continueDisabled, onContinue }: {
  readonly task: TaskProgress
  readonly continueDisabled?: boolean
  readonly onContinue: () => void
}) {
  const details = useRef<HTMLDetailsElement>(null)
  useEffect(() => {
    const panel = details.current
    if (!panel) return
    const dismiss = (event: PointerEvent) => {
      if (panel.open && !panel.contains(event.target as Node)) panel.open = false
    }
    const escape = (event: KeyboardEvent) => {
      if (panel.open && event.key === 'Escape') {
        panel.open = false
        panel.querySelector('summary')?.focus()
      }
    }
    document.addEventListener('pointerdown', dismiss)
    document.addEventListener('keydown', escape)
    return () => {
      document.removeEventListener('pointerdown', dismiss)
      document.removeEventListener('keydown', escape)
    }
  }, [])
  const done = task.todos.filter(todo => todo.status === 'done').length
  const items = deriveDeliverables(task)
  const label = task.status === 'running' && task.phase ? PHASE_LABELS[task.phase]
    : task.automatic && task.status === 'passed' ? '已执行的检查通过' : STATUS_LABELS[task.status]
  const title = task.goal || t('任务定义无效')
  return (
    <details className="task-progress" ref={details}>
      <summary className="turnchip-head task-progress-summary" title={title}>
        <span className={`task-progress-state task-progress-${task.status}`}>{t(label)}</span>
        <span className="turnchip-label">{title}</span>
        {task.todos.length > 0 ? (
          <span className="turnchip-count" aria-label={t('已完成 {done} 项，共 {total} 项', { done, total: task.todos.length })}>
            {done}/{task.todos.length}
          </span>
        ) : null}
      </summary>
      <div className="task-progress-panel">
        <strong>{title}</strong>
        {task.usage && <p>{Math.ceil(task.usage.elapsedMs / 1000)} s · {task.usage.tokens.toLocaleString()} tokens
          {task.usage.cost !== undefined && ' · ' + t('预估费用') + ' ' + task.usage.cost.toFixed(4)}
          {task.usage.incomplete && ' · ' + t('用量不完整')}</p>}
        {task.budget && <p>{t('任务预算')} · {task.budget.seconds} s · {task.budget.tokens} tokens
          {task.budget.cost !== undefined && ' · ' + t('费用上限') + ' ' + task.budget.cost}</p>}
        {items.length > 1 && <section>
          <h4>{t('交付项')}</h4>
          <ol className="task-deliverables">
            {items.map(({ text, after, status, path }, i) => (
              <li key={i}>
                <div>{text}</div>
                <div className="task-deliverable-evidence">
                  {after !== undefined && <span>{t('接在第 {n} 项之后', { n: after + 1 })}</span>}
                  <b className={'task-progress-' + status}>{t(!path ? '待独立核实' : status === 'passed'
                    ? '已确认文件变更' : status === 'failed' ? '文件检查未通过' : '待检查文件')}</b>
                  {path && <code>{path}</code>}
                </div>
              </li>
            ))}
          </ol>
        </section>}
        {task.suggestions?.length && !task.checks.length ? <TaskNotes title="可选项目检查" notes={task.suggestions} /> : null}
        {task.todos.length > 0 && <progress value={done} max={task.todos.length} aria-label={t('任务清单')} />}
        {task.repairs > 0 ? <p>{t('已尝试修复 {n} 次', { n: task.repairs })}</p> : null}
        <TaskNotes title="验收说明" notes={task.reasons} translate />
        {task.uiChecks?.length ? <TaskNotes title="界面验证" notes={task.uiChecks.map(check =>
          [t(check.status === 'passed' ? '已验证' : check.status === 'failed' ? '未通过' : '待验证'),
            check.target, ...check.assertions].join(' · '))}/> : null}
        {task.protectedPaths?.length ? <TaskNotes title="续跑保护" notes={task.protectedPaths} /> : null}
        {task.regressions?.length ? <TaskNotes title="修改前失败，修改后通过" notes={task.regressions} /> : null}
        <TaskNotes title="需要核对" notes={task.warnings} translate />
        {task.todos.length > 0 ? (
          <section>
            <h4>{t('任务清单')}</h4>
            <ul className="task-progress-todos">
              {task.todos.map(todo => (
                <li className={`turnchip-row turnchip-${todo.status}`} key={todo.id}>
                  <span className="turnchip-mark" aria-label={t(STEP_LABELS[todo.status])}>
                    {todo.status === 'done' ? '✓' : todo.status === 'in-progress' ? '▸' : '○'}
                  </span>
                  <span>{todo.text}</span>
                </li>
              ))}
            </ul>
          </section>
        ) : null}
        {task.checks.length > 0 ? (
          <section>
            <h4>{t('验收条件')}</h4>
            <ul>
              {task.checks.map((check, index) => (
                <li key={index}>
                  {task.results?.[index] && <b className={'task-progress-' + task.results[index]!.status}>
                    {t(STATUS_LABELS[task.results[index]!.status])} · </b>}
                  <span>{t(CHECK_LABELS[check.kind])} </span>
                  <code>{check.kind === 'commandSucceeded' ? check.command : check.path}</code>
                  {check.kind === 'fileContains' ? <code>{` · ${check.text}`}</code> : null}
                </li>
              ))}
            </ul>
          </section>
        ) : null}
        <TaskNotes title="约束" notes={task.constraints} />
        <TaskNotes title="已记录的文件变更" notes={task.changedPaths} />
        {taskCanContinue(task) ? (
          <button type="button" className="btn mini task-progress-continue" disabled={continueDisabled} onClick={() => {
            if (details.current) details.current.open = false
            onContinue()
          }}>
            {t('继续任务')}
          </button>
        ) : null}
        {taskCanContinue(task) && continueDisabled ? <p>{t('继续前请先处理当前草稿。')}</p> : null}
      </div>
    </details>
  )
}
