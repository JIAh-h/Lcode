import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { asSessionId, normalizePath } from '@lcode/util'
import { deriveChatTodos, deriveTaskProgress, InMemorySessionStore } from '@lcode/session'
import type { SessionRole, UserMessage } from '@lcode/session'
import { intent } from './intent.ts'
import { budgetReason, discoverChecks } from './planning.ts'
import { createTaskPolicy, parseTask, taskPrompt } from './task.ts'

let root: string
let session: InMemorySessionStore
let controller: AbortController
let turn: number

beforeEach(async () => {
  root = normalizePath(await mkdtemp(join(tmpdir(), 'lcode-task-')))
  session = new InMemorySessionStore(asSessionId('test'))
  controller = new AbortController()
  turn = 0
})
afterEach(async () => { await rm(root, { recursive: true, force: true }) })

function start(content?: UserMessage['content'], role: SessionRole = 'normal') {
  const resumedFrom = content === undefined ? turn : undefined
  session.append({ type: 'turn/start', data: { turn: ++turn } })
  if (content !== undefined) session.append({ type: 'user/message', data: { role: 'user', content } })
  return createTaskPolicy(() => root)({ session, turn, resumedFrom, sessionId: 'test', role, signal: controller.signal })
}
const progress = () => deriveTaskProgress(session.events())
const end = (reason: 'completed' | 'cancelled' = 'completed') => session.append({ type: 'turn/end', data: { turn, reason } })

describe('显式任务的执行边界', () => {
  it('按项目约定验收只采信宿主实际检查，失败不自动重复调用插件', async () => {
    for (const exitCode of [1, 0]) {
      const policy = await start('/task 按项目约定验收\n/test node --test\n/repair')
      session.append({ type: 'tool/call', data: { turn, step: 1, callId: 'c', name: 'plugin_call', arguments: '{}' } })
      session.append({ type: 'tool/result', data: {
        turn, step: 1, message: { role: 'user', toolCallId: 'c', content: '我已通过', isError: false },
        meta: { pluginChecks: [{ root, command: 'node --test', exitCode }] },
      } })
      expect(await policy!.requestNextStep(1)).toBe(false)
      expect(progress()?.status).toBe(exitCode ? 'failed' : 'passed')
      end()
    }
  })

  it('按行解析检查条件、约束和计划，保留命令中的空格', () => {
    const spec = parseTask('/task 实现需求\r\n\r\n保持兼容\n/require 不改接口\n/step 开发\n/step 验证\n/exists out\n/changed app\n/contains app | ok|done\n/within src\n/test echo "a  b"\n/repair')
    expect(spec.constraints).toEqual(['保持兼容', '不改接口'])
    expect(spec.todos.map(t => t.text)).toEqual(['开发', '验证'])
    expect(spec.checks).toEqual([
      { kind: 'fileExists', path: 'out' }, { kind: 'fileChanged', path: 'app' },
      { kind: 'fileContains', path: 'app', text: 'ok|done' }, { kind: 'changesWithin', path: 'src' },
      { kind: 'commandSucceeded', command: 'echo "a  b"' },
    ])
    expect(spec.repairOnce).toBe(true)
    for (const text of ['/task', '/task ' + 'a'.repeat(8193), '/task x\n/test', '/task x\n/contains x', '/task x\n/extra y',
      '/task x\n/within ..\\external', '/task x' + '\n/step do'.repeat(51)]) {
      expect(() => parseTask(text)).toThrow()
    }
  })

  it('普通聊天、附件、普通恢复、Router 与 Worker 均不启用任务', async () => {
    expect(taskPrompt([])).toBe('')
    expect((await start())!.beforeTool).toBeDefined()
    await start([{ type: 'image', data: 'x', mediaType: 'image/png' }])
    expect(await start()).toBeUndefined()
    await start([{ type: 'text', text: '只读分析' }])
    expect((await start())!.beforeTool).toBeDefined()
    expect(await start('/task 假任务', 'worker')).toBeUndefined()
    expect(await start('/task 假任务', 'router')).toBeUndefined()
    expect(await start([{ type: 'image', data: 'x', mediaType: 'image/png' }])).toBeUndefined()
    expect((await start('你好'))!.beforeTool!({ name: 'write', arguments: '{}', callId: 'x' })).toContain('只读')
    end('cancelled')
    expect((await start())!.beforeTool).toBeDefined()
    end('cancelled')
    await start('一段文字')
    end('cancelled')
    expect(await start()).toBeUndefined()
  })

  it('无可继续的任务、缺少目标或已通过时不调用模型', async () => {
    const invalid = await start('/continue-task')
    expect(invalid!.stopBeforeStep(1)).toBe(true)
    expect(await invalid!.requestNextStep(1)).toBe(false)
    expect(progress()?.status).toBe('blocked')
    end()
    expect((await start('/continue-task'))!.stopBeforeStep(1)).toBe(true)
    end()
    await writeFile(join(root, 'ok'), '')
    const ok = await start('/task 检查\n/exists ok')
    await ok!.requestNextStep(1)
    end()
    expect(progress()?.status).toBe('passed')
    expect(taskPrompt(session.events())).toBe('')
    expect((await start('/continue-task'))!.stopBeforeStep(1)).toBe(true)
  })

  it('按原始事件恢复中断的任务、步骤与补充要求，回退后不显示撤回任务', async () => {
    await start('/task 构建\n/step 写代码\n/require 不发布')
    session.append({ type: 'todo/write', data: { todos: [{ id: '1', text: '写代码', status: 'in-progress' }] } })
    end('cancelled')
    expect(progress()?.status).toBe('interrupted')
    const next = await start()
    expect(progress()?.todos[0]?.status).toBe('in-progress')
    expect(taskPrompt(session.events())).toContain('不发布')
    await next!.requestNextStep(1)
    end()
    const prior = session.length
    await start('/continue-task 补充测试')
    expect(progress()?.constraints).toEqual(['不发布', '补充测试'])
    end()
    session.append({ type: 'session/rewound', data: { toSeq: prior, discarded: 4, restoredPaths: [], removedPaths: [], unrestoredPaths: [] },
      surfaceOp: { op: 'replace', start: 1, end: 2 } })
    expect(progress()?.turn).toBe(2)
    expect(progress()?.constraints).toEqual(['不发布'])
    await start('新话题')
    expect(progress()).toBeUndefined()
  })

  it('插话、计划被替换和未完成步骤不能被文件存在性掩盖', async () => {
    await writeFile(join(root, 'ok'), 'exists')
    const policy = await start('/task 生成报告\n/exists ok\n/step 审查\n/repair')
    session.append({ type: 'user/message', data: { role: 'user', content: '另加要求' } })
    session.append({ type: 'todo/write', data: { todos: [{ id: '2', text: '其他工作', status: 'pending' }] } })
    expect(taskPrompt(session.events())).toContain('原定步骤')
    expect(await policy!.requestNextStep(1)).toBe(false)
    expect(progress()?.status).toBe('unverified')
    expect(progress()?.warnings).toHaveLength(3)
  })

  it('不接受重排或折叠重名步骤的快照，继续时保持原计划，不泄漏到聊天', async () => {
    await start('hello')
    const todos = [{ id: 'a', text: '测试', status: 'done' }] as const
    session.append({ type: 'todo/write', data: { todos } })
    expect(deriveChatTodos(session.events())).toEqual(todos)
    end()
    const task = await start('/task 发布前检查\n/step 测试\n/step 构建\n/step 测试')
    session.append({ type: 'todo/write', data: { todos } })
    await task!.requestNextStep(1)
    end()
    await start('/continue-task')
    expect(progress()?.todos.map(t => t.text)).toEqual(['测试', '构建', '测试'])
    end('cancelled')
    await start('新话题')
    expect(deriveChatTodos(session.events())).toEqual([])
  })

  it('无法完整追踪的工具、越界和审批拒绝不自动补做', async () => {
    const policy = await start('/task 修改\n/within src\n/exists missing\n/repair')
    session.append({ type: 'tool/call', data: { turn, step: 1, callId: '1', name: 'shell', arguments: '{}' } })
    expect(await policy!.requestNextStep(1)).toBe(false)
    expect(progress()?.warnings).toHaveLength(1)
    end()
    const blocked = await start('/task 写入\n/exists ok\n/repair')
    session.append({ type: 'approval/decided', data: { callId: '2', result: 'rejected', decidedAt: 1, decidedBy: 'human' } })
    expect(await blocked!.requestNextStep(1)).toBe(false)
    expect(progress()?.status).toBe('blocked')
    end()
    const scoped = await start('/task 改动\n/within src\n/exists missing\n/repair')
    expect(await scoped!.requestNextStep(1)).toBe(false)
    end()
    const steered = await start('/task 检查\n/exists missing\n/repair')
    session.append({ type: 'user/message', data: { role: 'user', content: '先等等' } })
    expect(await steered!.requestNextStep(1)).toBe(false)
  })

  it('修复预算在六个额外步骤后耗尽，后续手动继续不能再领一次', async () => {
    const policy = await start([{ type: 'text', text: '/task 交付\n/exists out\n/repair' }])
    expect(policy!.stopBeforeStep(1)).toBe(false)
    expect(await policy!.requestNextStep(2)).toBe(true)
    expect(taskPrompt(session.events())).toContain('上次未通过')
    expect(policy!.stopBeforeStep(8)).toBe(false)
    expect(policy!.stopBeforeStep(9)).toBe(true)
    expect(progress()?.status).toBe('blocked')
    end()
    const continued = await start('/continue-task')
    expect(await continued!.requestNextStep(1)).toBe(false)
    expect(progress()?.repairs).toBe(1)
    end()
    await start('/task 新任务')
    expect(progress()?.repairs).toBe(0)
  })

  it('区分局部约束、全局只读和先分析再修复', async () => {
    const tests = await start('只运行测试')
    expect(tests!.beforeTool!({ name: 'shell', callId: 'bad', arguments: '{"command":"pnpm test && echo x"}' })).toContain('只读')
    expect(tests!.beforeTool!({ name: 'shell', callId: 'empty', arguments: '{}' })).toContain('只读')
    expect(tests!.beforeTool!({ name: 'edit', callId: 'a', arguments: '{}' })).toContain('只读')
    end()
    await start('帮我看看原因并修复，不要修改接口')
    expect(progress()?.automatic).toBe(true)
    end()
    const policy = await start('只读分析，先不要改代码')
    expect(policy!.beforeTool!({ name: 'shell', callId: 's', arguments: '{}' })).toContain('只读')
    expect(progress()).toBeUndefined()
  })

  it('确认只接续最近的方案，不会从咨询或危险操作推断授权', async () => {
    const check = await start('继续')
    expect(check!.stopBeforeStep(1)).toBe(false)
    expect(await check!.requestNextStep(1)).toBe(false)
    end()
    const other = await start('了解一下')
    expect(await other!.requestNextStep(1)).toBe(false)
    end()
    await start('开始吧')
    expect(progress()).toBeUndefined()
    end()
    await start('给我发布方案')
    end()
    await start('可以，开始吧')
    expect(progress()).toBeUndefined()
    end()
    await start([{ type: 'image', data: 'x', mediaType: 'image/png' }])
    end()
    await start('开始吧')
    end()
    await start([{ type: 'text', text: '请分析登录修复方案' }])
    end()
    const policy = await start('可以，开始吧')
    expect(progress()).toMatchObject({ goal: '请分析登录修复方案', automatic: true })
    await policy!.requestNextStep(1)
    expect(progress()?.status).toBe('unverified')
    end()
    await start('新话题')
    expect(progress()).toBeUndefined()
  })

  it('自然语言任务识别不授予写权限，插话要求停止修改后拦截后续工具', async () => {
    const policy = await start('修改按钮颜色')
    const tool = (name: string) => policy!.beforeTool!({ name, callId: 'x', arguments: '{}' })
    expect(tool('edit')).toBeUndefined()
    session.append({ type: 'user/message', data: { role: 'user', content: '先不要修改' } })
    expect(tool('edit')).toContain('只读')
    expect(tool('read')).toBeUndefined()
    await policy!.requestNextStep(1)
    expect(progress()?.status).toBe('unverified')
  })

  it('验收过程中取消时不产生通过或补做结论', async () => {
    const policy = await start('/task 交付\n/exists out\n/repair')
    controller.abort()
    expect(await policy!.requestNextStep(1)).toBe(false)
    expect(session.events().some(e => e.type === 'task/evaluated')).toBe(false)
  })
})

describe('真实评测中的意图边界', () => {
  it('实现判断条件属于任务，独立咨询和只读要求仍拦截写入', async () => {
    await start('修改 dates.ts，实现函数判断日期是否为有效日期。运行 pnpm test。')
    expect(progress()).toMatchObject({ automatic: true, checks: [{ path: 'dates.ts' }, { command: 'pnpm test' }] })
    end()
    for (const text of ['修改日期逻辑是否有必要？', '判断这个日期是否有效？', '只分析，判断日期是否有效']) {
      const p = await start(text)
      expect(progress()).toBeUndefined()
      expect(p!.beforeTool!({ name: 'write', arguments: '{}', callId: 'deny' })).toContain('只读')
      end()
    }
  })

  it('文件中的函数说明合并展示，不能吞掉独立文件目标', async () => {
    await start('修改 color.ts，实现函数 parse。将颜色转换为三个数字。更新 README.md。')
    expect(progress()?.deliverables).toHaveLength(2)
    expect(progress()?.checks).toMatchObject([{ path: 'color.ts' }, { path: 'README.md' }])
  })
})

describe('执行过程复核', () => {
  it('先展示计划阶段，执行和验证阶段由工具调用派生', async () => {
    await start('/task 修改页面\n/test pnpm run build')
    expect(progress()?.phase).toBe('planning')
    session.append({ type: 'tool/call', data: { turn, step: 1, callId: 'a', name: 'edit', arguments: '{}' } })
    expect(progress()?.phase).toBe('executing')
    session.append({ type: 'tool/call', data: { turn, step: 2, callId: 'b', name: 'shell', arguments: '{"command":"pnpm run build"}' } })
    expect(progress()?.phase).toBe('verifying')
  })

  it('仅运行测试时不放行构建或文件修改', async () => {
    const policy = await start('只运行测试')
    expect(policy!.beforeTool!({ name: 'shell', arguments: '{"command":"npm run build"}', callId: 'a' })).toContain('只读')
  })

  it('无用量时停止预算任务，未配置预算的任务仍可运行', async () => {
    const p = await start('/task 调查\n/budget 60 1000')
    session.append({ type: 'assistant/message', data: { turn, step: 1, message: { role: 'assistant', content: [] } } })
    expect(p!.stopBeforeStep(2)).toBe(true)
    expect(progress()?.usage?.incomplete).toBe(true)
  })

  it('支持自然语言承接，不会将只读请求升级为执行权限', async () => {
    await start('请分析修复方案')
    end()
    await start('那就按你说的做')
    expect(progress()?.goal).toBe('请分析修复方案')
    end()
    const p = await start('先别改，只给方案')
    expect(p!.beforeTool!({ name: 'write', arguments: '{}', callId: 'deny' })).toContain('只读')
    expect(progress()).toBeUndefined()
  })
})

describe('自主任务交付', () => {
  it('将多个文件目标、约束和命令分别记录，按项给出结果', async () => {
    const policy = await start('修改 a.ts，更新 b.ts，保持接口兼容，运行 pnpm test')
    expect(progress()).toMatchObject({
      constraints: ['保持接口兼容'],
      checks: [{ path: 'a.ts' }, { path: 'b.ts' }, { command: 'pnpm test' }],
    })
    await policy!.requestNextStep(1)
    expect(progress()).toMatchObject({ status: 'failed', failure: 'missing',
      results: [{ status: 'unverified' }, { status: 'unverified' }, { status: 'failed' }] })
  })

  it('不从配置中复制或执行脚本内容', async () => {
    await writeFile(join(root, 'package.json'), JSON.stringify({ scripts: { test: 'echo secret', build: 'build', pretest: 'echo hi' } }))
    await writeFile(join(root, 'pnpm-lock.yaml'), '')
    await writeFile(join(root, 'go.mod'), '')
    expect(await discoverChecks(root)).toEqual(['pnpm test', 'pnpm run build', 'go test ./...'])
  })

  it('仅显式恢复可以越过聊天，预算沿用且不计入聊天用量', async () => {
    const answer = (input: number) => session.append({ type: 'assistant/message', data: {
      turn, step: 1, message: { role: 'assistant', content: [] }, usage: { input, output: 1 },
    } })
    const first = await start('/task 修复\n/budget 60 100 1 10 20\n/test pnpm test')
    answer(20)
    await first!.requestNextStep(1)
    end()
    await start('你好')
    answer(1000)
    end()
    await start('继续')
    expect(progress()).toBeUndefined()
    end()
    const resumed = await start('/continue-task')
    expect(resumed!.stopBeforeStep(1)).toBe(false)
    answer(80)
    expect(resumed!.beforeTool!({ name: 'write', arguments: '{}', callId: 'w' })).toContain('Token')
    expect(resumed!.stopBeforeStep(2)).toBe(true)
    expect(progress()).toMatchObject({ status: 'blocked', failure: 'budget', usage: { tokens: 102, cost: 0.00104 } })
  })

  it('费用达到上限时不会继续请求模型', async () => {
    const p = await start('/task 报告\n/budget 60 5000 0.01 10 20')
    session.append({ type: 'assistant/message', data: {
      turn, step: 1, message: { role: 'assistant', content: [] }, usage: { input: 1000, output: 0 },
    } })
    expect(p!.stopBeforeStep(2)).toBe(true)
    expect(progress()?.reasons[0]).toContain('费用')
  })

  it('相同失败没有进展时不耗尽所有修复额度', async () => {
    const policy = await start('/task 修复\n/exists missing\n/repair 3')
    expect(await policy!.requestNextStep(1)).toBe(true)
    expect(await policy!.requestNextStep(2)).toBe(false)
    expect(progress()).toMatchObject({ failure: 'stalled', repairs: 1 })
  })

  it('方案请求保持咨询模式，无法解析的命令不算验证', async () => {
    expect(intent('请制定迁移计划')).toBe('consult')
    await start('/task 验证')
    for (const args of ['{', 'null']) {
      session.append({ type: 'tool/call', data: { turn, step: 1, callId: args, name: 'shell', arguments: args } })
      expect(progress()?.phase).toBe('executing')
    }
  })

  it('验收时预算用尽会阻止补做', async () => {
    expect(budgetReason({ tokens: 0, elapsedMs: 1000, incomplete: false }, { seconds: 1, tokens: 10 })).toContain('时间')
    const policy = await start('/task 修复\n/budget 60 10\n/repair')
    session.append({ type: 'assistant/message', data: {
      turn, step: 1, message: { role: 'assistant', content: [] }, usage: { input: 9, output: 1 },
    } })
    expect(await policy!.requestNextStep(1)).toBe(false)
    expect(progress()).toMatchObject({ status: 'blocked', failure: 'budget' })
  })

  it('多项目探测兼容无效配置，提示未独立验收的交付项', async () => {
    for (const file of ['Cargo.toml', 'pytest.ini', 'package.json']) await writeFile(join(root, file), '')
    expect(await discoverChecks(root)).toEqual(['cargo test', 'python -m pytest'])
    await writeFile(join(root, 'package.json'), JSON.stringify({ scripts: { test: 'vitest' } }))
    await writeFile(join(root, 'yarn.lock'), '')
    expect(await discoverChecks(root)).toContain('yarn test')
    const policy = await start('修改 a.ts，优化布局')
    await policy!.requestNextStep(1)
    expect(progress()?.warnings).toContain('部分交付项缺少独立检查，请逐项核对')
  })

  it.each([true, false])('读取 npm 建议，缺验证时补做前重新检查信任状态 %s', async trusted => {
    await writeFile(join(root, 'package.json'), JSON.stringify({ scripts: { test: 'vitest' } }))
    let allowed = true
    session.append({ type: 'turn/start', data: { turn: ++turn } })
    session.append({ type: 'user/message', data: { role: 'user', content: '修改 a.ts，验证功能' } })
    const p = await createTaskPolicy(() => root, () => allowed)({ session, turn, resumedFrom: undefined, sessionId: 'test', role: 'normal', signal: controller.signal })
    expect(taskPrompt(session.events())).toContain('npm test')
    await writeFile(join(root, 'a.ts'), 'ok')
    session.append({ type: 'tool/call', data: { turn, step: 1, callId: 'w', name: 'write', arguments: '{"path":"a.ts"}' } })
    session.append({ type: 'tool/result', data: { turn, step: 1, message: { role: 'user', toolCallId: 'w', content: 'ok', isError: false } } })
    allowed = trusted
    expect(await p!.requestNextStep(1)).toBe(trusted)
    if (!trusted) return
    const tool = (name: string) => p!.beforeTool!({ name, callId: 'x', arguments: '{"command":"echo hi"}' })
    expect(tool('shell')).toContain('测试命令')
    expect(tool('delete')).toContain('禁止')
    expect(tool('read')).toBeUndefined()
  })

  it('预算进入任务提示，重复预算被拒绝', async () => {
    const goal = '/task 修改\n/budget 60 100'
    expect(() => parseTask(goal + '\n/budget 60 100')).toThrow('只能声明一次')
    await start(goal)
    expect(taskPrompt(session.events())).toContain('任务预算')
  })

  it('兼容没有交付项和建议的旧版自动任务', async () => {
    session.append({ type: 'turn/start', data: { turn: ++turn } })
    session.append({ type: 'task/started', data: {
      turn, originTurn: turn, automatic: true, goal: '修改文件', checks: [], baseline: [], todos: [], constraints: [], repairOnce: true,
    } })
    end('cancelled')
    const p = await start('/continue-task')
    expect(await p!.requestNextStep(1)).toBe(false)
    expect(progress()?.status).toBe('unverified')
  })

  it.each(['', '\n/exists b'])('文件检查进行中取消，后续有无检查都不写入结论 %s', async extra => {
    const p = await start('/task 验证\n/exists a' + extra)
    const pending = p!.requestNextStep(1)
    controller.abort()
    expect(await pending).toBe(false)
    expect(progress()?.status).toBe('running')
  })

  it.each(['/budget 60 100 1 0 0', '/repair 4', '/repair 0', '/budget 0 10', '/budget 60 100 -1 0 0', '/budget 60 10 20'])('拒绝错误参数 %s', line => {
    expect(() => parseTask('/task 修改\n' + line)).toThrow()
  })
})
