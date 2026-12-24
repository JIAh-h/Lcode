import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { createApprovalService } from '@lcode/approval'
import { OpenAiCompatibleAdapter } from '@lcode/llm-openai-compatible'
import { ReplayLlmAdapter, type ReplayScript } from '@lcode/llm-replay'
import type { WorkerDispatchInput } from '@lcode/orchestration'
import type { SandboxService } from '@lcode/sandbox'
import { closeIndexDb } from '@lcode/session-persistence-sqlite'
import { normalizePath, type JsonObject } from '@lcode/util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createAgentRuntime, type AgentRuntime } from './agent-runtime.ts'

// 评测使用真实运行时和临时工作区。模型和系统沙箱由测试提供，
// 因此结果衡量任务编排、权限策略、存储和验收行为。
const sandbox: SandboxService = {
  status: async () => ({
    available: true,
    mechanism: 'test',
    knownEscapeSurfaces: [],
    degraded: false,
    capabilities: {
      platform: 'test',
      mechanism: 'test',
      boundaries: {
        filesystem: { state: 'enforced', plannedMechanism: 'test', message: '测试 Provider' },
        network: { state: 'enforced', plannedMechanism: 'test', message: '测试 Provider' },
        spawn: { state: 'enforced', plannedMechanism: 'test', message: '测试 Provider' },
      },
      reason: '测试 Provider',
    },
  }),
  wrap: async (argv) => ({ enforced: true, wrappedArgv: argv }),
}

const provider = 'p12-offline'
const model = 'p12-model'
const reply = (text = '任务已结束。'): ReplayScript => ({
  provider, model,
  chunks: [
    { type: 'text-delta', text },
    { type: 'done', message: { role: 'assistant', content: [{ type: 'text', text }] } },
  ],
})
function call(name: string, input: JsonObject): ReplayScript {
  const id = `eval-${name}`
  return {
    provider, model,
    chunks: [
      { type: 'tool-call-delta', callId: id, name, argsDelta: JSON.stringify(input) },
      { type: 'done', message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } },
    ],
  }
}

const tempParent = realpathSync(tmpdir())
let root: string
let home: string
let workspace: string
let otherWorkspace: string
let runtime: AgentRuntime | undefined

beforeEach(() => {
  root = mkdtempSync(join(tempParent, 'lcode-p12-eval-'))
  home = normalizePath(join(root, 'data'))
  workspace = normalizePath(join(root, 'workspace'))
  otherWorkspace = normalizePath(join(root, 'other'))
  mkdirSync(workspace)
  mkdirSync(otherWorkspace)
  vi.stubGlobal('fetch', async () => { throw new Error('离线评测禁止真实网络请求') })
})

async function shutdown() {
  try {
    await runtime?.dispose()
  } finally {
    runtime = undefined
    closeIndexDb(home)
  }
}

afterEach(async () => {
  try {
    await shutdown()
  } finally {
    vi.unstubAllGlobals()
    const resolved = realpathSync(root)
    if (dirname(resolved) === tempParent && /^lcode-p12-eval-[a-zA-Z0-9]{6}$/.test(basename(resolved))) {
      rmSync(resolved, { recursive: true, force: true, maxRetries: 3 })
    }
  }
})

async function start(scripts: readonly ReplayScript[] = [reply()]): Promise<AgentRuntime> {
  const approval = createApprovalService({ channel: { ask: async () => 'allowed-once' } })
  runtime = await createAgentRuntime({ home, workspaceRoot: workspace, sandbox, approval, orchestrationMode: 'auto' })
  runtime.ctx.get('workspaceTrust').setTrusted(workspace, true)
  runtime.ctx.get('llm').register(new ReplayLlmAdapter(scripts))
  await runtime.ctx.get('agentDefaultModel').set({ provider, model })
  return runtime
}

const eventsOf = (rt: AgentRuntime, sessionId: string) => rt.sessions.sessionServiceFor(sessionId).events()
const wait = <T>(assertion: () => T) => vi.waitFor(assertion, { timeout: 10000, interval: 12 })
async function turn(rt: AgentRuntime, cwd: string, text: string, injection?: string) {
  const { session_id } = await rt.sessions.create({ cwd })
  const { agent_id } = await rt.agents.create({ session_id })
  if (injection !== undefined) {
    await rt.agents.inject({ agent_id, content: [{ type: 'text', text: injection }] })
  }
  await rt.agents.followup({ agent_id, content: [{ type: 'text', text }] })
  await wait(() => expect(eventsOf(rt, session_id).some(event => event.type === 'turn/end')).toBe(true))
  await rt.sessions.flush({ session_id })
  return { session_id, agent_id }
}

async function router(rt: AgentRuntime) {
  const { session_id } = await rt.sessions.create({ cwd: workspace })
  rt.sessionRoles.setRole(session_id, 'router')
  return session_id
}

async function worker(rt: AgentRuntime, routerSessionId: string, input: Omit<WorkerDispatchInput, 'routerSessionId'>) {
  const receipt = await rt.orchestration.dispatch({ routerSessionId, ...input })
  expect(receipt.materialized).toBe(true)
  const finished = await wait(() => {
    const event = eventsOf(rt, routerSessionId).find(
      event => event.type === 'worker/completed' && event.data.taskId === receipt.taskId,
    )
    expect(event).toBeDefined()
    return event!
  })
  expect(finished.data, JSON.stringify(finished.data)).toMatchObject({ outcome: 'completed' })
  return { receipt, finished }
}

const testFile = 'result.txt'
const writeResult = (content: string) => call('write', { path: testFile, content })
const command = (exitCode: number) => process.platform === 'win32' ? `exit /b ${exitCode}` : `exit ${exitCode}`

describe('P12 离线评测 · 产物验收', () => {
  it.each([['result.txt', 'passed'], ['src', 'failed']])('检查实际写入范围 %s', async (path, status) => {
    const rt = await start([writeResult('changed'), reply()])
    const { finished } = await worker(rt, await router(rt), {
      task: '写入结果', checks: [{ kind: 'changesWithin', path }, { kind: 'fileChanged', path: testFile }],
    })
    expect(finished.data).toMatchObject({ acceptance: { status } })
  })
  it.each([true, false])('可选补做只执行一次，重新验收，修复成功 %s', async fixed => {
    const rt = await start(fixed ? [reply(), writeResult('fixed'), reply()] : [reply(), reply()])
    const id = await router(rt)
    const { receipt, finished } = await worker(rt, id, {
      task: '创建结果文件', checks: [{ kind: 'fileExists', path: testFile }], repairOnce: true,
    })
    expect(finished.data).toMatchObject({ acceptance: { status: fixed ? 'passed' : 'failed' } })
    expect(eventsOf(rt, id).filter(e => e.type === 'worker/notified')).toHaveLength(1)
    expect(eventsOf(rt, receipt.workerSessionId).filter(e => e.type === 'turn/end')).toHaveLength(2)
  })
  it('真实 write 工具创建文件，交付通过验收', async () => {
    const rt = await start([writeResult('accepted'), reply()])
    const { finished } = await worker(rt, await router(rt), {
      task: '创建结果文件', checks: [{ kind: 'fileExists', path: testFile }],
    })
    expect(readFileSync(join(workspace, testFile), 'utf8')).toBe('accepted')
    expect(finished.data).toMatchObject({
      outcome: 'completed', acceptance: { status: 'passed' },
      artifacts: { changedPaths: [expect.stringContaining(testFile)] },
    })
  })

  it('模型声称完成但未调用工具，缺失的文件导致验收失败', async () => {
    const rt = await start()
    const { finished } = await worker(rt, await router(rt), {
      task: '创建结果文件', checks: [{ kind: 'fileExists', path: testFile }],
    })
    expect(existsSync(join(workspace, testFile))).toBe(false)
    expect(finished.data).toMatchObject({
      outcome: 'completed', acceptance: { status: 'failed', reasons: expect.arrayContaining([expect.any(String)]) },
    })
  })

  it('未受信任的工作区拒绝写入，产物列表不会记录失败的调用', async () => {
    const rt = await start([writeResult('blocked'), reply()])
    rt.ctx.get('workspaceTrust').setTrusted(workspace, false)
    const { finished, receipt } = await worker(rt, await router(rt), {
      task: '创建结果文件', checks: [{ kind: 'fileExists', path: testFile }],
    })
    expect(existsSync(join(workspace, testFile))).toBe(false)
    expect(eventsOf(rt, receipt.workerSessionId).find(event => event.type === 'tool/result')).toMatchObject({
      data: { error: { code: 'ET-DENIED' } },
    })
    expect(finished.data).toMatchObject({ acceptance: { status: 'failed' }, artifacts: { changedPaths: [] } })
  })

  it('同名文件仅存在于其他工作区，验收仍失败', async () => {
    writeFileSync(join(otherWorkspace, testFile), 'unrelated')
    const rt = await start()
    const { finished } = await worker(rt, await router(rt), { task: '创建结果文件', checks: [{ kind: 'fileExists', path: testFile }] })
    expect(finished.data).toMatchObject({ acceptance: { status: 'failed' } })
  })

  it.each([
    { name: '新内容满足条件', content: 'expected result', status: 'passed' },
    { name: '文件存在但内容不满足条件', content: 'different result', status: 'failed' },
  ])('$name', async ({ content, status }) => {
    const rt = await start([writeResult(content), reply()])
    const { finished } = await worker(rt, await router(rt), {
      task: '写入预期内容',
      checks: [{ kind: 'fileExists', path: testFile }, { kind: 'fileContains', path: testFile, text: 'expected' }],
    })
    expect(readFileSync(join(workspace, testFile), 'utf8')).toBe(content)
    expect(finished.data).toMatchObject({ acceptance: { status } })
  })

  it('没有当前 Worker 的读取或写入证据，不能验收已有文件的内容', async () => {
    writeFileSync(join(workspace, testFile), 'expected result')
    const rt = await start()
    const { finished } = await worker(rt, await router(rt), {
      task: '确认结果内容', checks: [{ kind: 'fileContains', path: testFile, text: 'expected' }],
    })
    expect(finished.data).toMatchObject({ acceptance: { status: 'unverified' } })
  })

  it.each([
    { name: '修改已有文件', content: 'updated', status: 'passed' },
    { name: '已有文件被写入相同内容', content: 'before', status: 'failed' },
  ])('$name', async ({ content, status }) => {
    writeFileSync(join(workspace, testFile), 'before')
    const rt = await start([writeResult(content), reply()])
    const { finished } = await worker(rt, await router(rt), {
      task: '更新结果文件', checks: [{ kind: 'fileChanged', path: testFile }],
    })
    expect(readFileSync(join(workspace, testFile), 'utf8')).toBe(content)
    expect(finished.data).toMatchObject({ acceptance: { status } })
  })

  it.each([
    { exitCode: 0, status: 'passed' },
    { exitCode: 7, status: 'failed' },
  ])('实际命令退出码 $exitCode', async ({ exitCode, status }) => {
    const checkCommand = command(exitCode)
    const rt = await start([call('shell', { command: checkCommand, description: '运行固定退出码' }), reply()])
    const { finished, receipt } = await worker(rt, await router(rt), {
      task: '运行命令', checks: [{ kind: 'commandSucceeded', command: checkCommand }],
    })
    expect(eventsOf(rt, receipt.workerSessionId).find(event => event.type === 'tool/result')).toMatchObject({
      data: { message: { isError: false, content: expect.stringMatching(new RegExp(`"exitCode"\\s*:\\s*${exitCode}`)) } },
    })
    expect(finished.data).toMatchObject({ acceptance: { status } })
  })

  it('可验证命令未执行，验收失败', async () => {
    const rt = await start([reply('命令运行成功')])
    const { finished } = await worker(rt, await router(rt), {
      task: '运行命令', checks: [{ kind: 'commandSucceeded', command: command(0) }],
    })
    expect(finished.data).toMatchObject({ acceptance: { status: 'failed' } })
  })

  it.each([
    { name: '兼容已有可判定的自然语言条件', doneWhen: 'result.txt exists on disk', status: 'failed' },
    { name: '研究任务需要人工确认', doneWhen: '说明两种实现各自的权衡', status: 'unverified' },
    { name: '未声明条件的任务需要人工确认', doneWhen: undefined, status: 'unverified' },
  ])('$name', async ({ doneWhen, status }) => {
    const rt = await start()
    const { finished } = await worker(rt, await router(rt), { task: '离线示例', doneWhen })
    expect(finished.data).toMatchObject({ outcome: 'completed', acceptance: { status } })
  })

  it('Router 工具转发结构化判据，并收到验收失败的汇报', async () => {
    const rt = await start([reply('Worker 声称已交付'), reply('Router 收到汇报')])
    const routerSessionId = await router(rt)
    const { agent_id } = await rt.agents.create({ session_id: routerSessionId })
    const checks = [{ kind: 'fileExists', path: testFile }]
    const dispatched = await rt.ctx.get('tools').execute(
      { callId: 'eval-dispatch', name: 'dispatch_worker', arguments: JSON.stringify({ task: '产出结果文件', checks }) },
      { signal: new AbortController().signal, scope: { sessionId: routerSessionId, agentId: agent_id } },
    )
    expect(dispatched).toMatchObject({ ok: true, value: { state: 'dispatched' } })
    await wait(() => expect(eventsOf(rt, routerSessionId).find(event => event.type === 'turn/end')).toMatchObject({
      data: { reason: 'completed' },
    }))
    const events = eventsOf(rt, routerSessionId)
    expect(events.find(event => event.type === 'worker/dispatched')).toMatchObject({ data: { checks } })
    expect(events.find(event => event.type === 'worker/completed')).toMatchObject({ data: { acceptance: { status: 'failed' } } })
    expect(JSON.stringify(events.find(event => event.type === 'user/message')?.data)).toContain('验收未通过')
  })
})

class OfflineHttpAdapter extends OpenAiCompatibleAdapter {
  override providerRetryPolicy() {
    return { ...super.providerRetryPolicy(), baseDelayMs: 1 }
  }
}

describe('P12 离线评测 · 模型 HTTP 故障恢复', () => {
  it.each([
    { name: '正常请求', statuses: [200], retries: 0, reason: 'completed' },
    { name: '408 请求超时后恢复', statuses: [408, 200], retries: 1, reason: 'completed' },
    { name: '429 限流后恢复', statuses: [429, 200], retries: 1, reason: 'completed' },
    { name: '502 网关错误后恢复', statuses: [502, 200], retries: 1, reason: 'completed' },
    { name: '503 服务不可用后恢复', statuses: [503, 200], retries: 1, reason: 'completed' },
    { name: '504 网关超时后恢复', statuses: [504, 200], retries: 1, reason: 'completed' },
    { name: '身份验证失败直接结束', statuses: [401], retries: 0, reason: 'error' },
    { name: '耗尽重试预算', statuses: [503, 503, 503], retries: 2, reason: 'error' },
  ])('$name', async ({ statuses, retries, reason }) => {
    const rt = await start()
    let calls = 0
    rt.ctx.get('llm').register(new OfflineHttpAdapter({
      id: provider,
      name: 'P12 离线 HTTP',
      baseUrl: 'https://offline.invalid/v1',
      apiKeyRef: '',
      credentials: { resolve: async () => undefined, describeSource: async () => undefined },
      fetch: async (url) => {
        expect(String(url)).toContain('/chat/completions')
        const status = statuses[calls++]
        if (status === undefined) throw new Error('HTTP 次数超出预期')
        if (status !== 200) return Response.json({ error: { message: '离线测试故障' } }, { status })
        const message = { choices: [{ index: 0, delta: { role: 'assistant', content: '离线回应' }, finish_reason: 'stop' }] }
        return new Response(`data: ${JSON.stringify(message)}\n\ndata: [DONE]\n\n`, {
          headers: { 'content-type': 'text/event-stream' },
        })
      },
    }))
    const { session_id } = await turn(rt, workspace, '发送离线请求')
    const events = eventsOf(rt, session_id)
    expect(calls).toBe(statuses.length)
    expect(events.filter(event => event.type === 'request/retry')).toHaveLength(retries)
    expect(events.findLast(event => event.type === 'turn/end')).toMatchObject({ data: { reason } })
    expect(events.filter(event => event.type === 'user/message')).toHaveLength(1)
  }, 15000)
})

describe('P12 离线评测 · 会话和工作区', () => {
  it.each([
    { name: '同工作区可搜索历史', sameWorkspace: true },
    { name: '其他工作区无法搜索这段历史', sameWorkspace: false },
  ])('$name', async ({ sameWorkspace }) => {
    const marker = 'OfflineProjectSearchMarker127'
    const rt = await start([reply(), call('session_search', { query: marker }), reply()])
    const source = await turn(rt, workspace, marker)
    const target = await turn(rt, sameWorkspace ? workspace : otherWorkspace, '搜索项目历史')
    const result = eventsOf(rt, target.session_id).find(event => event.type === 'tool/result')
    expect(result?.data.message.isError).toBe(false)
    expect(JSON.stringify(result?.data.message.content).includes(source.session_id)).toBe(sameWorkspace)
  })

  it.each([
    { name: '同工作区注入项目记忆', sameWorkspace: true },
    { name: '其他工作区不注入项目记忆', sameWorkspace: false },
  ])('$name', async ({ sameWorkspace }) => {
    const marker = 'OFFLINE_PROJECT_MEMORY_P12'
    const rt = await start([call('remember', { scope: 'project', content: marker }), reply(), reply()])
    const stored = await turn(rt, workspace, '记住项目约定')
    expect(eventsOf(rt, stored.session_id).find(event => event.type === 'tool/result')?.data.message.isError).toBe(false)
    const next = await turn(rt, sameWorkspace ? workspace : otherWorkspace, '读取项目约定')
    const request = eventsOf(rt, next.session_id).findLast(event => event.type === 'request/header')
    expect(request).toBeDefined()
    expect(request?.data.header.system.includes(marker)).toBe(sameWorkspace)
  })

  it('回放动态注入并保持系统提示词稳定', async () => {
    const rt = await start([reply(), reply()])
    const marker = 'P12_OFFLINE_INJECTION'
    const first = await turn(rt, workspace, '带有动态提示的任务', marker)
    const second = await turn(rt, workspace, '另一项任务')
    const firstHeader = eventsOf(rt, first.session_id).findLast(event => event.type === 'request/header')!
    const secondHeader = eventsOf(rt, second.session_id).findLast(event => event.type === 'request/header')!
    const firstReplay = await rt.sessions.replay({ session_id: first.session_id, up_to_seq: firstHeader.seq })
    const secondReplay = await rt.sessions.replay({ session_id: second.session_id, up_to_seq: secondHeader.seq })
    expect(JSON.stringify(firstReplay.messages.at(-1))).toContain(marker)
    expect(JSON.stringify(secondReplay.messages)).not.toContain(marker)
    expect(firstHeader.data.header.system).toBe(secondHeader.data.header.system)
  })

  it.each([
    { name: '验收成功可在重启后查询', exists: true, status: 'passed' },
    { name: '验收失败可在重启后查询', exists: false, status: 'failed' },
  ])('$name', async ({ exists, status }) => {
    const rt = await start(exists ? [writeResult('restart sample'), reply()] : [reply()])
    const routerSessionId = await router(rt)
    const { receipt } = await worker(rt, routerSessionId, {
      task: '提供可查的交付结果', checks: [{ kind: 'fileExists', path: testFile }],
    })
    await rt.sessions.flush({ session_id: routerSessionId })
    await shutdown()
    const reopened = await start()
    await reopened.sessions.resume({ session_id: routerSessionId })
    expect(reopened.orchestration.list({ routerSessionId })).toMatchObject([
      { taskId: receipt.taskId, state: 'settled', acceptance: { status } },
    ])
    expect(reopened.orchestration.running(routerSessionId)).toBe(0)
    expect(existsSync(join(workspace, testFile))).toBe(exists)
  })

  it('会话重启后恢复未收尾回合且不重复派发旧工具', async () => {
    const rt = await start()
    const { session_id } = await rt.sessions.create({ cwd: workspace })
    const log = rt.sessions.sessionServiceFor(session_id)
    log.append({ type: 'turn/start', data: { turn: 1 } })
    log.append({ type: 'user/message', data: { role: 'user', content: '从断点继续' } })
    log.append({ type: 'step/start', data: { turn: 1, step: 1 } })
    log.append({ type: 'assistant/message', data: {
      turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'tool_use', id: 'pending', name: 'write', input: {} }] },
    } })
    log.append({ type: 'tool/call', data: { turn: 1, step: 1, callId: 'pending', name: 'write', arguments: '{}' } })
    await rt.sessions.flush({ session_id })
    await shutdown()
    const reopened = await start()
    expect((await reopened.sessions.resume({ session_id })).repaired).toBe(true)
    const { agent_id } = await reopened.agents.resume({ session_id })
    expect((await reopened.agents.resumeTurn({ agent_id })).resumed).toBe(true)
    await wait(() => expect(eventsOf(reopened, session_id).findLast(event => event.type === 'turn/end')).toMatchObject({
      data: { turn: 2, reason: 'completed' },
    }))
    const events = eventsOf(reopened, session_id)
    expect(events.filter(event => event.type === 'tool/call')).toHaveLength(1)
    expect(events.filter(event => event.type === 'user/message')).toHaveLength(1)
    expect(events.findLast(event => event.type === 'turn/start')).toMatchObject({ data: { turn: 2, resumedFrom: 1 } })
  })
})
