import { describe, expect, it } from 'vitest'
import { formatDeliverables, parseExplicitTask, parseRunArgs } from './run.ts'

it('多项交付分开报告文件证据和未核实的需求', () => {
  expect(formatDeliverables({ checks: [] })).toBe('')
  const report = formatDeliverables({
    deliverables: ['修改 a.ts', '再优化布局'], deliverablePlan: [{ check: 0 }, { after: 0 }],
    checks: [{ kind: 'fileChanged', path: 'a.ts' }, { kind: 'commandSucceeded', command: 'npm test' }],
    results: [{ status: 'passed', reasons: [] }, { status: 'passed', reasons: [] }],
  })
  expect(report).toContain('文件变更 a.ts [passed]')
  expect(report).toContain('交付项 2（接第 1 项） 再优化布局 · 待独立核实')
})

describe('lcode run 参数', () => {
  it('只在用户显式传入时授信目标工作区', () => {
    expect(parseRunArgs(['--cwd', 'D:/repo', '--trust-workspace', '修复测试'])).toEqual({
      cwd: 'D:/repo',
      prompt: '修复测试',
      session: undefined,
      trustWorkspace: true,
    })
    expect(parseRunArgs(['继续任务'])).toMatchObject({ prompt: '继续任务', trustWorkspace: false })
  })

  it('接受原样传入的多行显式任务，不把普通聊天误判为任务', () => {
    const source = '/task 修复登录并补充测试\n/require 保留已有行为\n/step 找出失败原因\n/changed src/login.ts\n/test pnpm test\n/repair'
    expect(parseExplicitTask(source)).toEqual({ kind: 'task', goal: '修复登录并补充测试', source })
    expect(parseExplicitTask('帮我看看这个报错')).toMatchObject({ kind: 'chat' })
    expect(parseExplicitTask('/task ')).toMatchObject({ kind: 'invalid' })
  })

  it('识别续跑 DSL，具体指令由内核解析', () => {
    expect(parseExplicitTask('/continue-task\n/require 保留改动')).toMatchObject({ kind: 'continue' })
    expect(parseExplicitTask('/task 生成报告\n/contains report.md | 结果')).toMatchObject({ kind: 'task' })
    expect(parseExplicitTask('/task 修复\n/exec Remove-Item')).toMatchObject({ kind: 'task' })
  })

  it('支持任务文件参数并拒绝缺少路径的参数形状', () => {
    expect(parseRunArgs(['--task-file', 'D:/task.txt'])).toMatchObject({ prompt: '', taskFile: 'D:/task.txt' })
    expect(parseRunArgs(['--task-file', '--cwd'])).toMatchObject({ taskFile: '' })
  })
})
