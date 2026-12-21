import { useState } from 'react'
import { t } from '../i18n/index.ts'

const OPTIONS = {
  '/step': { label: '计划步骤', field: '步骤说明' },
  '/require': { label: '约束', field: '必须遵守的要求' },
  '/exists': { label: '文件存在', field: '工作区相对路径' },
  '/changed': { label: '文件已变更', field: '工作区相对路径' },
  '/contains': { label: '文件包含文本', field: '工作区相对路径' },
  '/within': { label: '文件变更范围', field: '工作区相对路径' },
  '/budget': { label: '任务预算', field: '秒数 Token上限 [费用上限 输入单价 输出单价]' },
  '/test': { label: '命令退出码为零', field: '验收命令' },
} as const
type TaskOption = keyof typeof OPTIONS

export function taskDraftKind(value: string): 'start' | 'continue' | undefined {
  const text = value.trimStart()
  if (/^\/task(?:\s|$)/.test(text)) return 'start'
  if (/^\/continue-task(?:\s|$)/.test(text)) return 'continue'
  return undefined
}

export function taskDraftGoal(value: string): string {
  return value.trimStart().split(/\r?\n/, 1)[0]!.slice('/task'.length).trim()
}

export function appendTaskOption(value: string, option: TaskOption, input: string, fragment: string): string {
  const parameter = input.trim()
  if (parameter === '' || /[\r\n]/.test(parameter)) return value
  let suffix = ''
  if (option === '/contains') {
    const expected = fragment.trim()
    if (expected === '' || /[\r\n]/.test(expected) || parameter.includes('|')) return value
    suffix = ' | ' + expected
  }
  return value.trimEnd() + '\n' + option + ' ' + parameter + suffix
}

export function withTaskRepair(value: string, enabled: boolean): string {
  const lines = value.split(/\r?\n/).filter(line => !/^\/repair(?:\s|$)/.test(line.trim()))
  if (enabled) return lines.join('\n').trimEnd() + '\n/repair'
  return lines.join('\n')
}

export function TaskDraftOptions({ value, onChange }: {
  readonly value: string
  readonly onChange: (updated: string) => void
}) {
  const [option, setOption] = useState<TaskOption>('/step')
  const [parameter, setParameter] = useState('')
  const [fragment, setFragment] = useState('')
  const goalMissing = taskDraftGoal(value) === ''
  const updated = appendTaskOption(value, option, parameter, fragment)
  const repair = value.match(/^\/repair(?:[ \t]+([1-3]))?[ \t]*$/m)

  return (
    <div className="taskdraft">
      <div className="taskdraft-label">{t('任务草稿')}</div>
      {goalMissing ? <p role="status">{t('在 /task 后填写任务目标。')}</p> : (
        <details>
          <summary>{t('添加步骤、约束和验收条件')}</summary>
          <form className="taskdraft-options" onSubmit={event => {
            event.preventDefault()
            if (updated === value) return
            onChange(updated)
            setParameter('')
            setFragment('')
          }}>
            <select aria-label={t('任务选项类型')} value={option} onChange={event => {
              setOption(event.target.value as TaskOption)
              setParameter('')
              setFragment('')
            }}>
              {Object.entries(OPTIONS).map(([key, entry]) => (
                <option key={key} value={key}>{t(entry.label)}</option>
              ))}
            </select>
            <input
              aria-label={t(OPTIONS[option].field)}
              placeholder={t(OPTIONS[option].field)}
              value={parameter}
              onChange={event => setParameter(event.target.value)}
            />
            {option === '/contains' ? (
              <input
                aria-label={t('预期文本')}
                placeholder={t('预期文本')}
                value={fragment}
                onChange={event => setFragment(event.target.value)}
              />
            ) : null}
            <button type="submit" className="btn mini" disabled={updated === value}>{t('添加到草稿')}</button>
          </form>
          <label className="taskdraft-repair">
            <input type="checkbox" checked={!!repair} onChange={event => onChange(withTaskRepair(value, event.target.checked))} />
            {t('允许有限修复')}
          </label>
          {repair && <select aria-label={t('修复次数上限')} value={repair[1] ?? '1'}
            onChange={event => onChange(value.replace(repair[0], '/repair ' + event.target.value))}>
            {[1, 2, 3].map(n => <option value={n} key={n}>{t('最多 {n} 次', { n })}</option>)}
          </select>}
        </details>
      )}
    </div>
  )
}
