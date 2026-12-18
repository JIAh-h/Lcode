import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { asSessionId, normalizePath } from '@lcode/util'
import { deriveChatTodos, deriveTaskProgress, InMemorySessionStore } from '@lcode/session'
import type { SessionRole, UserMessage } from '@lcode/session'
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
