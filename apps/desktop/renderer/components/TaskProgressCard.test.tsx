import { renderToStaticMarkup } from 'react-dom/server'
import type { TaskProgress } from '@lcode/session'
import { describe, expect, it } from 'vitest'
import { TaskProgressCard, taskCanContinue } from './TaskProgressCard.tsx'
import { TaskDraftOptions, appendTaskOption, taskDraftGoal, taskDraftKind, withTaskRepair } from './TaskDraftOptions.tsx'
import { matchSlashCommands } from './slashCommands.ts'

const task: TaskProgress = {
  goal: '修复报价汇总',
  turn: 4,
  status: 'failed',
  repairOnce: true,
  repairs: 1,
  todos: [
    { id: '1', text: '修改汇总逻辑', status: 'done' },
    { id: '2', text: '运行测试', status: 'pending' },
  ],
  constraints: ['保留用户改动'],
  checks: [
    { kind: 'fileChanged', path: 'src/quote.ts' },
    { kind: 'fileContains', path: 'report.txt', text: '<ok>' },
    { kind: 'commandSucceeded', command: 'pnpm test' },
  ],
  changedPaths: ['src/quote.ts'],
  reasons: ['第 3 项命令失败'],
  warnings: ['计划中仍有未完成步骤'],
}

describe('任务草稿', () => {
  it('任务命令走正常发送，保留普通聊天和已有斜杠命令', () => {
    expect(taskDraftKind('/task 修复报价')).toBe('start')
    expect(taskDraftGoal(' /task 修复报价\r\n/step 定位问题')).toBe('修复报价')
    expect(taskDraftKind('/continue-task\n以原计划为准')).toBe('continue')
    expect(taskDraftKind('/tasks')).toBeUndefined()
    expect(taskDraftKind('讨论 /task')).toBeUndefined()
    expect(taskDraftKind('/compact')).toBeUndefined()
    expect(matchSlashCommands('task', '修复报价')).toEqual([])
    expect(matchSlashCommands('continue-task', '保留改动')).toEqual([])
    expect(matchSlashCommands('compact', '')).toHaveLength(1)
  })

  it('追加结构化条件不改写草稿，空参数和多行参数不产生指令', () => {
    const value = '/task 修复报价\n保留原有逻辑'
    expect(appendTaskOption(value, '/require', ' 使用现有工具 ', '')).toBe(value + '\n/require 使用现有工具')
    expect(appendTaskOption(value, '/contains', 'report.txt', 'OK | 2')).toBe(value + '\n/contains report.txt | OK | 2')
    expect(appendTaskOption(value, '/contains', 'report.txt', '')).toBe(value)
    expect(appendTaskOption(value, '/contains', 'other|report.txt', 'OK')).toBe(value)
    expect(appendTaskOption(value, '/step', ' ', '')).toBe(value)
    expect(appendTaskOption(value, '/step', '修改代码\n/repair', '')).toBe(value)
  })

  it('修复选项可撤销且不会重复添加，空目标提示用户填写', () => {
    const base = '/task 修复报价\n/test pnpm test'
    expect(withTaskRepair(base, true)).toBe(base + '\n/repair')
    expect(withTaskRepair(base + '\n/repair', true)).toBe(base + '\n/repair')
    expect(withTaskRepair(base + '\n/repair', false)).toBe(base)
    expect(renderToStaticMarkup(<TaskDraftOptions value="/task " onChange={() => {}} />)).toContain('在 /task 后填写任务目标。')
    expect(renderToStaticMarkup(<TaskDraftOptions value={base} onChange={() => {}} />)).toContain('添加步骤、约束和验收条件')
  })
})

it('逐项展示验收结论、时间和预估费用，支持指定修复次数', () => {
  const html = renderToStaticMarkup(<TaskProgressCard task={{
    ...task, usage: { tokens: 123, elapsedMs: 2345, cost: 0.25, incomplete: false },
    results: [{ status: 'passed', reasons: [] }, { status: 'failed', reasons: ['失败'] }],
  }} onContinue={() => {}} />)
  expect(html).toContain('123 tokens')
  expect(html).toContain('0.2500')
  expect(html).toContain('验收通过')
  expect(html).toContain('验收未通过')
  expect(withTaskRepair('/task 调整\n/repair 3', false)).toBe('/task 调整')
})

describe('任务进度卡', () => {
  it('仅标识文件证据，不把一条测试命令算作第二项的验收', () => {
    const html = renderToStaticMarkup(<TaskProgressCard task={{
      ...task, deliverables: ['修改报价', '再优化布局'], deliverablePlan: [{ check: 0 }, { after: 0 }],
      protectedPaths: ['quote.ts'], regressions: ['node --test'],
      results: [{ status: 'passed', reasons: [] }],
    }} onContinue={() => {}} />)
    expect(html).toContain('接在第 1 项之后')
    expect(html).toContain('续跑保护')
    expect(html).toContain('修改前失败，修改后通过')
    expect(html).toContain('已确认文件变更')
    expect(html).toContain('待独立核实')
    expect(html).toContain('再优化布局')
  })

  it('显示目标、完成进度、条件、证据、阻塞原因和修复次数', () => {
    const html = renderToStaticMarkup(<TaskProgressCard task={task} onContinue={() => {}} />)
    for (const phrase of [
      '修复报价汇总', '1/2', '验收未通过', '第 3 项命令失败', '计划中仍有未完成步骤',
      '修改汇总逻辑', '保留用户改动', '已记录的文件变更', 'src/quote.ts', 'report.txt',
      '&lt;ok&gt;', 'pnpm test', '已尝试修复 1 次', '继续任务',
    ]) {
      expect(html).toContain(phrase)
    }
  })

  it('已通过、运行中、无目标和无任务记录时不提供继续动作', () => {
    expect(taskCanContinue(undefined)).toBe(false)
    for (const ineligible of [{ ...task, status: 'passed' }, { ...task, status: 'running' }, { ...task, goal: '' }] as const) {
      expect(taskCanContinue(ineligible)).toBe(false)
      expect(renderToStaticMarkup(<TaskProgressCard task={ineligible} onContinue={() => {}} />)).not.toContain('继续任务')
    }
    for (const status of ['blocked', 'unverified', 'interrupted', 'failed'] as const) {
      expect(taskCanContinue({ ...task, status })).toBe(true)
    }
    expect(renderToStaticMarkup(<TaskProgressCard task={task} continueDisabled onContinue={() => {}} />)).toContain('disabled')
  })
})
