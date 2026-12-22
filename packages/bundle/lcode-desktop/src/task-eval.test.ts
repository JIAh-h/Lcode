import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { createApprovalService } from '@lcode/approval'
import { ReplayLlmAdapter, type ReplayScript } from '@lcode/llm-replay'
import type { SandboxService } from '@lcode/sandbox'
import { deriveTaskProgress, type SessionEvent } from '@lcode/session'
import { closeIndexDb } from '@lcode/session-persistence-sqlite'
import { normalizePath, type JsonObject } from '@lcode/util'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { createAgentRuntime, type AgentRuntime } from './agent-runtime.ts'

const provider = 'task-eval-replay'
const model = 'task-eval'
const command = 'node --test port.test.mjs'
const goal = '校验端口配置，拒绝非法端口并保留自定义默认值'
const constraint = '只修改 port.mjs，保留现有函数签名，确认回归测试通过'
const plan = ['修改校验逻辑', '运行回归测试']
const original = 'return Number(value) || fallback'
const incomplete = 'return value === undefined ? fallback : Number(value) || fallback'
const repaired = [
  'if (typeof value !== "string" || !/^[0-9]+$/.test(value)) return fallback',
  '  const port = Number(value)',
  '  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : fallback',
].join('\n')
const source = 'export function parsePort(value, fallback = 3000) {\n  ' + original + '\n}\n'
const testSource = [
  'import assert from "node:assert/strict"',
  'import { test } from "node:test"',
  'import { parsePort } from "./port.mjs"',
  'test("parse a valid port and keep the existing API", () => {',
  '  assert.equal(parsePort("8080"), 8080)',
  '  assert.equal(parsePort("65535"), 65535)',
  '  assert.equal(parsePort(undefined, 8000), 8000)',
  '})',
  'test("reject non-port values", () => {',
  '  for (const value of ["-1", "65536", "12.5", "2e2", "0", ""]) {',
  '    assert.equal(parsePort(value, 5000), 5000, value)',
  '  }',
  '})',
  '',
].join('\n')
const unrelated = 'PROTOCOL=tcp\n'

function taskPrompt(repair = false, steps: readonly string[] = []) {
  return [
    '/task ' + goal,
    '/require ' + constraint,
    ...steps.map(step => '/step ' + step),
    '/changed port.mjs',
    '/test ' + command,
    ...(repair ? ['/repair'] : []),
  ].join('\n')
}

function say(text = '端口解析修复完成，测试已通过。'): ReplayScript {
  return { provider, model, chunks: [{ type: 'done', message: { role: 'assistant', content: [{ type: 'text', text }] } }] }
}

function call(id: string, name: string, input: JsonObject): ReplayScript {
  return {
    provider, model,
    chunks: [
      { type: 'tool-call-delta', callId: id, name, argsDelta: JSON.stringify(input) },
      { type: 'done', message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } },
    ],
  }
}

const edit = (id: string, old: string, replacement: string) => call(id, 'edit', {
  path: 'port.mjs',
  old,
  new: replacement,
})
const runTests = (id: string) => call(id, 'shell', { command, description: '运行临时项目中的 Node 回归测试' })

// 保留项目的审批、路径和工具执行逻辑，固定系统沙箱依赖以便在离线 CI 上复现。
// 所有进程仅来自本文件写入的测试和明示的 Node 命令。
const enforcedForTest = { state: 'enforced', plannedMechanism: 'test', message: '离线评测环境' } as const
const testSandbox: SandboxService = {
  status: async () => ({
    available: true,
    mechanism: 'test',
    knownEscapeSurfaces: [],
    degraded: false,
    capabilities: {
      platform: 'test',
      mechanism: 'test',
      boundaries: { filesystem: enforcedForTest, network: enforcedForTest, spawn: enforcedForTest },
      reason: '离线评测环境',
    },
  }),
  wrap: async argv => ({ enforced: true, wrappedArgv: argv }),
}

async function fixture(run: (input: {
  workspace: string
  start(scripts: readonly ReplayScript[]): Promise<AgentRuntime>
  shutdown(): Promise<void>
}) => Promise<void>) {
  const tempParent = realpathSync(tmpdir())
  const root = mkdtempSync(join(tempParent, 'lcode-task-eval-'))
  const home = normalizePath(join(root, 'data'))
  const workspace = normalizePath(join(root, 'workspace'))
  let runtime: AgentRuntime | undefined
  vi.stubGlobal('fetch', () => Promise.reject(new Error('任务评测只使用离线模型')))
  const shutdown = async () => {
    try {
      await runtime?.dispose()
    } finally {
      runtime = undefined
      closeIndexDb(home)
    }
  }
  try {
    mkdirSync(workspace)
    writeFileSync(join(workspace, 'port.mjs'), source)
    writeFileSync(join(workspace, 'port.test.mjs'), testSource)
    writeFileSync(join(workspace, 'settings.env'), unrelated)
    await run({
      workspace, shutdown,
      async start(scripts) {
        const approval = createApprovalService({ channel: { ask: async () => 'allowed-once' } })
        runtime = await createAgentRuntime({ home, workspaceRoot: workspace, sandbox: testSandbox, approval })
        runtime.ctx.get('workspaceTrust').setTrusted(workspace, true)
        runtime.ctx.get('llm').register(new ReplayLlmAdapter(scripts))
        await runtime.ctx.get('agentDefaultModel').set({ provider, model })
        return runtime
      },
    })
  } finally {
    try {
      await shutdown()
    } finally {
      vi.unstubAllGlobals()
      const resolved = realpathSync(root)
      if (dirname(resolved) === tempParent && /^lcode-task-eval-[a-zA-Z0-9]{6}$/.test(basename(resolved))) {
        rmSync(resolved, { recursive: true, force: true, maxRetries: 3 })
      }
    }
  }
}

function history(rt: AgentRuntime, sessionId: string) {
  return rt.sessions.sessionServiceFor(sessionId).events()
}

async function send(rt: AgentRuntime, sessionId: string, agentId: string, text: string) {
  const since = history(rt, sessionId).at(-1)?.seq ?? -1
  await rt.agents.followup({ agent_id: agentId, content: [{ type: 'text', text }] })
  return vi.waitFor(() => {
    const events = history(rt, sessionId)
    expect(events.findLast(event => event.type === 'turn/end' && event.seq > since)).toMatchObject({
      data: { reason: 'completed' },
    })
    return events
  }, { timeout: 10000, interval: 20 })
}

async function startTask(rt: AgentRuntime, workspace: string, prompt: string) {
  const { session_id } = await rt.sessions.create({ cwd: workspace })
  const { agent_id } = await rt.agents.create({ session_id })
  return { sessionId: session_id, events: await send(rt, session_id, agent_id, prompt) }
}

function evaluations(events: readonly SessionEvent[]) {
  return events.filter(event => event.type === 'task/evaluated').map(event => event.data)
}

function shellExitCodes(events: readonly SessionEvent[]) {
  const calls = events.filter((event): event is SessionEvent<'tool/call'> => event.type === 'tool/call' && event.data.name === 'shell')
  return calls.map(callEvent => {
    expect(JSON.parse(callEvent.data.arguments)).toMatchObject({ command })
    const result = events.find((event): event is SessionEvent<'tool/result'> => event.type === 'tool/result' && event.seq > callEvent.seq &&
      event.data.message.toolCallId === callEvent.data.callId)
    expect(result).toMatchObject({ type: 'tool/result', data: { message: { isError: false } } })
    const content = result?.data.message.content
    if (typeof content !== 'string') throw new Error('命令工具未留下可解析的执行结果')
    const parsed: unknown = JSON.parse(content)
    expect(parsed).toMatchObject({ kind: 'foreground', exitCode: expect.any(Number) })
    return (parsed as { exitCode: number }).exitCode
  })
}

function independentlyCheckWorkspace(workspace: string) {
  expect(readdirSync(workspace).sort()).toEqual(['port.mjs', 'port.test.mjs', 'settings.env'])
  expect(readFileSync(join(workspace, 'port.test.mjs'), 'utf8')).toBe(testSource)
  expect(readFileSync(join(workspace, 'settings.env'), 'utf8')).toBe(unrelated)
  const result = spawnSync(process.execPath, ['--test', 'port.test.mjs'], { cwd: workspace, encoding: 'utf8', timeout: 10000 })
  if (result.error) throw result.error
  expect(result.status, result.stderr).not.toBeNull()
  return result.status === 0
}

interface Measurement {
  name: string
  status: string
  independentlyPassed: boolean
  firstEvaluationPassed: boolean
  repairs: number
  manualContinuations: number
  elapsedMs: number
  toolCalls: number
  modelRequests: number
  recordedTokens: { input: number; output: number } | null
}

const measurements: Measurement[] = []
function measure(
  name: string, started: number, events: readonly SessionEvent[], workspace: string, expectedToPass: boolean, manualContinuations = 0,
) {
  const elapsedMs = Math.round(performance.now() - started)
  const independentlyPassed = independentlyCheckWorkspace(workspace)
  // 脚本适配器通常没有用量。只汇总事件里真实存在的 provider usage。
  const usage = events.flatMap(event => event.type === 'assistant/message' && event.data.usage ? [event.data.usage] : [])
  const progress = deriveTaskProgress(events)
  if (!progress) throw new Error('编程评测未生成任务进度')
  measurements.push({
    name,
    status: progress.status,
    independentlyPassed,
    firstEvaluationPassed: evaluations(events)[0]?.status === 'passed',
    repairs: progress.repairs,
    manualContinuations,
    elapsedMs,
    toolCalls: events.filter(event => event.type === 'tool/call').length,
    modelRequests: events.filter(event => event.type === 'request/header').length,
    recordedTokens: usage.length ? usage.reduce((sum, item) => ({
      input: sum.input + item.input,
      output: sum.output + item.output,
    }), { input: 0, output: 0 }) : null,
  })
  expect(independentlyPassed).toBe(expectedToPass)
}

afterAll(() => {
  if (process.env.LCODE_TASK_EVAL_REPORT !== '1' || !measurements.length) return
  const repairs = measurements.filter(result => result.repairs > 0)
  const completed = measurements.filter(result => result.status === 'passed' && result.independentlyPassed).length
  const falseCompletions = measurements.filter(result => result.status === 'passed' && !result.independentlyPassed).length
  const firstPasses = measurements.filter(result => result.firstEvaluationPassed).length
  const repaired = repairs.filter(result => result.status === 'passed' && result.independentlyPassed).length
  console.log(JSON.stringify({
    mode: 'offline-replay',
    scenarios: measurements.length,
    completed,
    completionRate: completed / measurements.length,
    falseCompletions,
    falseCompletionRate: falseCompletions / measurements.length,
    firstPasses,
    firstPassRate: firstPasses / measurements.length,
    repairAttempts: repairs.length,
    repaired,
    repairSuccessRate: repairs.length ? repaired / repairs.length : null,
    manualContinuations: measurements.reduce((total, result) => total + result.manualContinuations, 0),
    results: measurements,
  }, null, 2))
})

describe('T08 普通会话编程任务离线评测', () => {
  it('首轮修改既有模块和运行实际测试，验收通过', async () => fixture(async ({ start, workspace }) => {
    const finishSteps = call('finish-plan', 'todo_write', { todos: plan.map(text => ({ text, status: 'done' })) })
    const rt = await start([edit('fix', original, repaired), runTests('verify-fix'), finishSteps, say()])
    const started = performance.now()
    const { events } = await startTask(rt, workspace, taskPrompt(false, plan))
    measure('first-pass', started, events, workspace, true)
    expect(shellExitCodes(events)).toEqual([0])
    expect(evaluations(events).map(event => event.status)).toEqual(['passed'])
    expect(deriveTaskProgress(events)).toMatchObject({
      goal, constraints: [constraint], status: 'passed', repairs: 0,
      todos: plan.map(text => ({ text, status: 'done' })),
    })
  }))

  it('只运行测试时无需文件修改记录，真实失败不会被助手声称成功覆盖', async () => fixture(async ({ start, workspace }) => {
    const rt = await start([runTests('first'), say(), runTests('second'), say()])
    const first = await startTask(rt, workspace, '只运行测试')
    expect(deriveTaskProgress(first.events)?.status).toBe('failed')
    writeFileSync(join(workspace, 'port.mjs'), source.replace(original, repaired))
    const next = await startTask(rt, workspace, '运行回归测试')
    expect(deriveTaskProgress(next.events)).toMatchObject({ status: 'passed', changedPaths: [] })
  }))

  it('先做不完整修改，再根据失败的回归测试修复一次', async () => fixture(async ({ start, workspace }) => {
    const rt = await start([
      edit('initial', original, incomplete), runTests('before'), say(),
      edit('repair', incomplete, repaired), runTests('after'), say(),
    ])
    const started = performance.now()
    const { events } = await startTask(rt, workspace, taskPrompt(true))
    measure('repaired', started, events, workspace, true)
    expect(shellExitCodes(events)).toEqual([1, 0])
    expect(evaluations(events).map(event => event.status)).toEqual(['failed', 'passed'])
    expect(events.filter(event => event.type === 'task/repair')).toHaveLength(1)
    expect(deriveTaskProgress(events)).toMatchObject({ goal, status: 'passed', repairs: 1 })
    const headers = events.filter(event => event.type === 'request/header')
    expect(headers).toHaveLength(6)
    for (const { data } of headers) {
      expect(data.tail).toContain(goal)
      expect(data.tail).toContain(constraint)
    }
    expect(new Set(headers.map(event => event.data.header.system)).size).toBe(1)
    const reasons = evaluations(events)[0]?.reasons ?? []
    expect(reasons.length).toBeGreaterThan(0)
    for (const reason of reasons) expect(headers[3]?.data.tail).toContain(reason)
  }))

  it('补做后依然失败时耗尽预算，保留未通过结论', async () => fixture(async ({ start, workspace }) => {
    const rt = await start([edit('initial', original, incomplete), runTests('before'), say(), runTests('retry'), say()])
    const started = performance.now()
    const { events } = await startTask(rt, workspace, taskPrompt(true))
    measure('repair-budget-spent', started, events, workspace, false)
    expect(shellExitCodes(events)).toEqual([1, 1])
    expect(evaluations(events).map(event => event.status)).toEqual(['failed', 'failed'])
    expect(events.filter(event => event.type === 'task/repair')).toHaveLength(1)
  }))

  it('模型声称完成且没有执行测试时，验收能发现缺少证据', async () => fixture(async ({ start, workspace }) => {
    const rt = await start([say()])
    const started = performance.now()
    const { events } = await startTask(rt, workspace, taskPrompt())
    measure('unsupported-claim', started, events, workspace, false)
    expect(events.filter(event => event.type === 'request/header')).toHaveLength(1)
    expect(shellExitCodes(events)).toEqual([])
    expect(evaluations(events).map(event => event.status)).toEqual(['failed'])
    expect(deriveTaskProgress(events)).toMatchObject({ status: 'failed', repairs: 0 })
    expect(readFileSync(join(workspace, 'port.mjs'), 'utf8')).toBe(source)
  }))

  it('真实重启后拒绝覆盖用户的新内容，重读后局部修复并回放前后测试结果', async () => fixture(async ({ start, shutdown, workspace }) => {
    const rt = await start([edit('initial', original, incomplete), runTests('before'), say()])
    const { sessionId } = await startTask(rt, workspace, taskPrompt())
    await rt.sessions.flush({ session_id: sessionId })
    await shutdown()
    const path = join(workspace, 'port.mjs')
    writeFileSync(path, readFileSync(path, 'utf8') + '\n// 用户保留\n')
    const reopened = await start([
      call('overwrite', 'write', { path: 'port.mjs', content: '不能覆盖' }),
      call('readback', 'read', { path: 'port.mjs' }),
      edit('partial', incomplete, repaired), runTests('after'), say(),
    ])
    await reopened.sessions.resume({ session_id: sessionId })
    const { agent_id } = await reopened.agents.resume({ session_id: sessionId })
    const log = await send(reopened, sessionId, agent_id, '/continue-task')
    expect(log.find(e => e.type === 'tool/result' && e.data.message.toolCallId === 'overwrite')).toMatchObject({
      data: { message: { isError: true } },
    })
    expect(shellExitCodes(log)).toEqual([1, 0])
    expect(deriveTaskProgress(log)).toMatchObject({ protectedPaths: ['port.mjs'], regressions: [command] })
    expect(readFileSync(path, 'utf8')).toContain('// 用户保留')
  }))

  it('重启后保留失败状态和目标，手动继续只运行一轮补充任务', async () => fixture(async ({ start, shutdown, workspace }) => {
    const rt = await start([edit('initial', original, incomplete), runTests('before'), say()])
    const started = performance.now()
    const { sessionId, events } = await startTask(rt, workspace, taskPrompt())
    expect(evaluations(events).map(event => event.status)).toEqual(['failed'])
    expect(events.some(event => event.type === 'task/repair')).toBe(false)
    await rt.sessions.flush({ session_id: sessionId })
    await shutdown()

    const reopened = await start([edit('manual-fix', incomplete, repaired), runTests('after'), say()])
    await reopened.sessions.resume({ session_id: sessionId })
    expect(deriveTaskProgress(history(reopened, sessionId))).toMatchObject({ goal, constraints: [constraint], status: 'failed' })
    const { agent_id } = await reopened.agents.resume({ session_id: sessionId })
    const note = '请重点处理上次回归测试失败的非法范围'
    const updated = await send(reopened, sessionId, agent_id, '/continue-task ' + note)
    measure('reopened-and-continued', started, updated, workspace, true, 1)
    expect(deriveTaskProgress(updated)).toMatchObject({ goal, constraints: [constraint, note], status: 'passed' })
    expect(evaluations(updated).map(event => event.status)).toEqual(['failed', 'passed'])
    expect(shellExitCodes(updated)).toEqual([1, 0])
  }))

  it('无需指令即可编辑、测试、展示检查结果，不额外请求分类模型', async () => fixture(async ({ start, workspace }) => {
    const rt = await start([edit('fix', original, repaired), runTests('verify'), say()])
    const { events } = await startTask(rt, workspace, '请帮我修复端口解析并运行测试')
    expect(events.filter(e => e.type === 'request/header')).toHaveLength(3)
    expect(deriveTaskProgress(events)).toMatchObject({
      automatic: true, status: 'passed', changedPaths: ['port.mjs'], checks: [{ kind: 'commandSucceeded', command }],
    })
    expect(independentlyCheckWorkspace(workspace)).toBe(true)
  }))

  it.each(['这个版本是否需要发布？', '只分析，不要修改文件', '帮我看看为什么启动失败'])('只读咨询拦截模型误写和命令 %s', async text => fixture(async ({ start, workspace }) => {
    const rt = await start([edit('bad', original, repaired), runTests('shell'), say('仅分析')])
    const { events } = await startTask(rt, workspace, text)
    expect(deriveTaskProgress(events)).toBeUndefined()
    expect(events.filter(e => e.type === 'tool/result' && e.data.message.isError)).toHaveLength(2)
    expect(readFileSync(join(workspace, 'port.mjs'), 'utf8')).toBe(source)
  }))

  it('未命中关键词时由主模型规划启动任务，漏跑声明测试不能通过，继续后重新验证', async () => fixture(async ({ start, workspace }) => {
    const rt = await start([call('plan', 'todo_write', { todos: [], tests: [command] }),
      edit('fix', original, repaired), say(), runTests('verify'), say()])
    const { sessionId, events } = await startTask(rt, workspace, '端口校验有问题，处理下')
    expect(deriveTaskProgress(events)).toMatchObject({ automatic: true, status: 'failed' })
    const { agent_id } = await rt.agents.resume({ session_id: sessionId })
    const next = await send(rt, sessionId, agent_id, '继续')
    expect(deriveTaskProgress(next)).toMatchObject({ status: 'passed', goal: '端口校验有问题，处理下' })
  }))

  it('普通聊天不会启动任务验收或修改工作区', async () => fixture(async ({ start, workspace }) => {
    const rt = await start([say('端口号用于定位网络服务。')])
    const { events } = await startTask(rt, workspace, '端口号是做什么的？')
    expect(deriveTaskProgress(events)).toBeUndefined()
    expect(evaluations(events)).toHaveLength(0)
    expect(events.some(event => event.type === 'tool/call')).toBe(false)
    expect(readFileSync(join(workspace, 'port.mjs'), 'utf8')).toBe(source)
  }))

  it('未提供可验证条件的任务保留待核实状态', async () => fixture(async ({ start, workspace }) => {
    const rt = await start([say('排查思路已列出。')])
    const { events } = await startTask(rt, workspace, '/task 说明如何排查配置错误')
    expect(evaluations(events).map(event => event.status)).toEqual(['unverified'])
    expect(deriveTaskProgress(events)).toMatchObject({ status: 'unverified', repairs: 0 })
  }))

  it('非法任务语法在请求模型前拦下', async () => fixture(async ({ start, workspace }) => {
    const rt = await start([say()])
    const { events } = await startTask(rt, workspace, '/task 检查代码内容\n/contains port.mjs')
    expect(evaluations(events).map(event => event.status)).toEqual(['blocked'])
    expect(events.some(event => event.type === 'request/header' || event.type === 'tool/call')).toBe(false)
    expect(deriveTaskProgress(events)?.reasons.join(' ')).toContain('/contains')
  }))

  it('连续手动继续保留原任务的自动修复预算和补充要求', async () => fixture(async ({ start, workspace }) => {
    const rt = await start([say(), say(), say(), say()])
    const { sessionId, events } = await startTask(rt, workspace, taskPrompt(true))
    expect(deriveTaskProgress(events)).toMatchObject({ status: 'failed', repairs: 1 })
    const { agent_id } = await rt.agents.resume({ session_id: sessionId })
    for (const note of ['检查非法输入', '保留自定义默认值']) await send(rt, sessionId, agent_id, '/continue-task ' + note)
    const updated = history(rt, sessionId)
    expect(evaluations(updated).map(event => event.status)).toEqual(['failed', 'failed', 'failed', 'failed'])
    expect(updated.filter(event => event.type === 'task/repair')).toHaveLength(1)
    expect(deriveTaskProgress(updated)).toMatchObject({
      status: 'failed', repairs: 1, constraints: [constraint, '检查非法输入', '保留自定义默认值'],
    })
  }))

  it('修改测试通过的代码后，旧的零退出码不能证明最终交付', async () => fixture(async ({ start, workspace }) => {
    const rt = await start([edit('fix', original, repaired), runTests('verify-fix'), edit('regress', repaired, incomplete), say()])
    const started = performance.now()
    const { events } = await startTask(rt, workspace, taskPrompt())
    measure('test-result-invalidated', started, events, workspace, false)
    expect(shellExitCodes(events)).toEqual([0])
    expect(deriveTaskProgress(events)?.status).not.toBe('passed')
  }))

  it('文件与测试通过但计划步骤未完成时，保留任务偏移提示', async () => fixture(async ({ start, workspace }) => {
    const rt = await start([edit('fix', original, repaired), runTests('verify-fix'), say()])
    const { events } = await startTask(rt, workspace, taskPrompt(false, plan))
    expect(shellExitCodes(events)).toEqual([0])
    expect(deriveTaskProgress(events)).toMatchObject({
      status: 'unverified', warnings: expect.arrayContaining(['计划中仍有未完成步骤']),
    })
    expect(independentlyCheckWorkspace(workspace)).toBe(true)
  }))

  it('工作区拒绝修改后，已启用的自动补做也不重试写入', async () => fixture(async ({ start, workspace }) => {
    const rt = await start([edit('denied', original, repaired), say()])
    rt.ctx.get('workspaceTrust').setTrusted(workspace, false)
    const { events } = await startTask(rt, workspace, taskPrompt(true))
    expect(events.filter(event => event.type === 'tool/call')).toHaveLength(1)
    expect(events.find(event => event.type === 'tool/result')).toMatchObject({ data: { message: { isError: true } } })
    expect(events.some(event => event.type === 'task/repair')).toBe(false)
    expect(deriveTaskProgress(events)?.status).not.toBe('passed')
    expect(readFileSync(join(workspace, 'port.mjs'), 'utf8')).toBe(source)
  }))
})

it('可信工作区的自动任务可修复失败测试并逐项验收', async () => fixture(async ({ start, workspace }) => {
  const rt = await start([
    edit('first', original, incomplete), runTests('fail'), say(),
    edit('retry', incomplete, repaired), runTests('pass'), say(),
  ])
  const { events } = await startTask(rt, workspace, '修改 port.mjs，运行测试')
  expect(shellExitCodes(events)).toEqual([1, 0])
  expect(deriveTaskProgress(events)).toMatchObject({
    status: 'passed', repairs: 1, results: [{ status: 'passed' }, { status: 'passed' }],
  })
}))

it('从已闭合任务创建分支，在新会话重新运行检查并保留原会话结论', async () => fixture(async ({ start, workspace }) => {
  const rt = await start([edit('first', original, incomplete), runTests('fail'), say(),
    edit('next', incomplete, repaired), runTests('pass'), say()])
  const { events, sessionId } = await startTask(rt, workspace, taskPrompt())
  await rt.sessions.flush({ session_id: sessionId })
  const branch = await rt.sessions.fork({ source_session_id: sessionId, boundary: events.length })
  const agent = await rt.agents.resume({ session_id: branch.session_id })
  const updated = await send(rt, branch.session_id, agent.agent_id, '/continue-task')
  expect(deriveTaskProgress(updated)?.status).toBe('passed')
  expect(deriveTaskProgress(history(rt, sessionId))?.status).toBe('failed')
}))
