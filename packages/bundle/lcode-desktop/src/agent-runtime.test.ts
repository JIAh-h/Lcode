import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, parse, resolve } from 'node:path'
import { ReplayLlmAdapter } from '@lcode/llm-replay'
import type { ReplayScript } from '@lcode/llm-replay'
import type { LlmAdapter } from '@lcode/llm'
import { ERROR_CODES, LcodeErrorImpl, normalizePath } from '@lcode/util'
import type { SandboxService } from '@lcode/sandbox'
import type { LspService } from '@lcode/lsp'
import type { WebService } from '@lcode/web'
import { createApprovalService } from '@lcode/approval'
import type { ApprovalService } from '@lcode/approval'
import { loadLog } from '@lcode/session-persistence-jsonl'
import { attachmentPath, putAttachment } from '@lcode/session-api'
import type { ContentBlock } from '@lcode/session'
import { closeAllIndexDbs, openIndexDb } from '@lcode/session-persistence-sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createAgentRuntime } from './agent-runtime.ts'
import type { AgentRuntime } from './agent-runtime.ts'

/**
 * **对话闭环**的装配验收（docs/24 T5.2/T5.3）。
 *
 * 判据（用户可见的那条）：
 * > 输入一句话 → 拿到模型回复 → 会话落进 `~/.lcode/sessions/` → 索引里查得到
 *
 * 用 `llm-replay` 驱动，**不联网、不花钱**（15 §7 快照重放策略）。
 * 这里盯的是**接线**：引擎的事件到底有没有写穿到 JSONL、有没有进索引。
 * （`agent-loop` 自身的行为在它自己的包里测过，这里不重复。）
 */

let home = ''
let runtime: AgentRuntime | null = null

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'lcode-runtime-'))
})

afterEach(async () => {
  await runtime?.dispose()
  runtime = null
  closeAllIndexDbs()
  rmSync(home, { recursive: true, force: true })
})

const textScript: ReplayScript = {
  provider: 'custom',
  model: 'test-model',
  chunks: [
    { type: 'text-delta', text: '改完了，' },
    { type: 'text-delta', text: '测试也过了。' },
    { type: 'done', message: { role: 'assistant', content: [{ type: 'text', text: '改完了，测试也过了。' }] } },
  ],
}

const terminalOpenScript: ReplayScript = {
  provider: 'custom',
  model: 'test-model',
  chunks: [
    { type: 'tool-call-delta', callId: 'terminal-open', name: 'terminal', argsDelta: '{"op":"open"}' },
    {
      type: 'done',
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'terminal-open', name: 'terminal', input: { op: 'open' } }],
      },
    },
  ],
}

const blockedWriteScript: ReplayScript = {
  provider: 'custom',
  model: 'test-model',
  chunks: [
    {
      type: 'tool-call-delta',
      callId: 'blocked-write',
      name: 'write',
      argsDelta: '{"path":"should-not-exist.txt","content":"blocked"}',
    },
    {
      type: 'done',
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'blocked-write', name: 'write', input: { path: 'should-not-exist.txt', content: 'blocked' } }],
      },
    },
  ],
}

const submittedPlanScript: ReplayScript = {
  provider: 'custom',
  model: 'test-model',
  chunks: [
    { type: 'tool-call-delta', callId: 'submit-plan', name: 'submit_plan', argsDelta: '{"summary":"创建验收文件","steps":["写入验收文件"]}' },
    {
      type: 'done',
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'submit-plan', name: 'submit_plan', input: { summary: '创建验收文件', steps: ['写入验收文件'] } }],
      },
    },
  ],
}

const writeAfterPlanScript: ReplayScript = {
  provider: 'custom',
  model: 'test-model',
  chunks: [
    { type: 'tool-call-delta', callId: 'write-after-plan', name: 'write', argsDelta: '{"path":"planned.txt","content":"done"}' },
    {
      type: 'done',
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'write-after-plan', name: 'write', input: { path: 'planned.txt', content: 'done' } }],
      },
    },
  ],
}

/** 装配测试不验证 OS 沙箱本身，显式注入受保护 Provider，避免以裸实现掩盖业务断言。 */
const enforcedSandbox: SandboxService = {
  status: async () => ({
    available: true,
    mechanism: 'test',
    knownEscapeSurfaces: [],
    degraded: false,
    capabilities: {
      platform: 'test',
      mechanism: 'test',
      boundaries: {
        filesystem: { state: 'enforced', plannedMechanism: 'test', message: '测试 Provider 已强制' },
        network: { state: 'enforced', plannedMechanism: 'test', message: '测试 Provider 已强制' },
        spawn: { state: 'enforced', plannedMechanism: 'test', message: '测试 Provider 已强制' },
      },
      reason: '测试 Provider 已强制',
    },
  }),
  wrap: async (argv) => ({ enforced: true, wrappedArgv: argv }),
}

/** PTY 的真实数据链测试要验证 node-pty 本身，故显式模拟尚未接入原生 PTY 的降级环境。 */
const degradedSandbox: SandboxService = {
  ...enforcedSandbox,
  status: async () => ({
    ...(await enforcedSandbox.status()),
    available: false,
    mechanism: 'none',
    degraded: true,
    reason: '测试环境没有原生 PTY 沙箱。',
  }),
  wrap: async (argv) => ({ enforced: false, wrappedArgv: argv, degradationReason: '测试环境没有原生 PTY 沙箱。' }),
}

/** 建运行时并把 replay 适配器注册成 `custom`（与设置页里那家同名，模拟真实链路） */
async function makeRuntime(
  scripts: readonly ReplayScript[],
  sandbox: SandboxService = enforcedSandbox,
  approval?: ApprovalService,
  workspaceRoot?: string,
): Promise<AgentRuntime> {
  const rt = await createAgentRuntime({ home, sandbox, ...(approval === undefined ? {} : { approval }), ...(workspaceRoot === undefined ? {} : { workspaceRoot }) })
  const llm = rt.ctx.get('llm')
  // 用 replay 顶掉真实适配器：`ctx.llm` 是注册表，按 provider 名查找（消费方不知道实现）
  llm.register(new ReplayLlmAdapter(scripts))
  const models = rt.ctx.get('agentDefaultModel')
  await models.set({ provider: 'custom', model: 'test-model' })
  runtime = rt
  return rt
}

/**
 * 提交一句话并**等到那一轮真的跑完**。
 *
 * 为什么不能"followup 完就断言"：`agents.followup` **只返回入队回执**，不等本轮结果
 *（21 §2.2：「等待某个区间是调用方自己的事」）。契约给的等待判据是
 * `agents.watch` 的 idle 事件带 `seq`（此刻日志长度）——**`idleSeq >= 回执 seq` 即跑完**。
 *
 * 这个判据也正是 UI 要用的那个：渲染层不能靠"发送成功"就当拿到了回复。
 */
async function sendAndWait(rt: AgentRuntime, agentId: string, input: string | readonly ContentBlock[]): Promise<void> {
  const status = rt.agents.watch({ agent_id: agentId })
  const content: readonly ContentBlock[] = typeof input === 'string' ? [{ type: 'text', text: input }] : input
  const receipt = await rt.agents.followup({ agent_id: agentId, content })
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('等待本轮结束超时（5s）')), 5000)
    const stop = status.subscribe((event) => {
      if (event.status !== 'idle') return
      // 回执的 seq 是"本轮 user/message 的 seq"；idle 时的 seq 是"此刻日志长度"。
      // 长度大于起点就说明这一轮写完了。
      if ((event.seq ?? 0) > receipt.seq) {
        clearTimeout(timer)
        stop()
        resolve()
      }
    })
  })
  status.close()
}

/** 跑一轮对话，返回 sessionId */
async function runTurn(rt: AgentRuntime, text = '把 parse.ts 换成结构化解析'): Promise<string> {
  const { session_id } = await rt.sessions.create({ cwd: '/repo/web', title: '对话测试' })
  const { agent_id } = await rt.agents.create({ session_id })
  await sendAndWait(rt, agent_id, text)
  await rt.sessions.flush({ session_id })
  return session_id
}

describe('A. 对话闭环：一句话 → 回复 → 落盘 → 可查', () => {
  it('问答和追问复用现有模型请求，差异只放在消息尾部', async () => {
    const rt = await makeRuntime([textScript, textScript])
    const { session_id } = await rt.sessions.create({ cwd: '/repo/web' })
    const { agent_id } = await rt.agents.create({ session_id })
    await sendAndWait(rt, agent_id, '什么是微服务？')
    await sendAndWait(rt, agent_id, '你觉得刚才的方案合理吗？')
    const events = rt.sessions.sessionServiceFor(session_id).events()
    const headers = events.filter(event => event.type === 'request/header')
    expect(headers).toHaveLength(2)
    expect(headers[0]!.data.tail).toContain('优先直接回答')
    expect(headers[1]!.data.tail).toContain('结合已有对话')
    expect(headers[0]!.data.header.system).toBe(headers[1]!.data.header.system)
    expect(events.some(event => event.type === 'tool/call')).toBe(false)
  })

  it('回放与实际请求一致，覆盖附件、单轮技能、压缩、回退和重启', async () => {
    const rt = await makeRuntime([textScript, textScript, textScript])
    const adapter = new ReplayLlmAdapter([textScript, textScript, textScript])
    const captured: { readonly system: string; readonly messages: readonly unknown[]; readonly tools: unknown }[] = []
    rt.ctx.get('llm').register({
      providerInfo: () => adapter.providerInfo(),
      listModels: signal => adapter.listModels(signal),
      resolveModel: selection => adapter.resolveModel(selection),
      prepareCall: (selection, options) => adapter.prepareCall(selection, options),
      providerRetryPolicy: () => adapter.providerRetryPolicy(),
      stream(call, signal) {
        captured.push(call.request.body as typeof captured[number])
        return adapter.stream(call, signal)
      },
    })
    const { session_id } = await rt.sessions.create({ cwd: '/repo/web' })
    const { agent_id } = await rt.agents.create({ session_id })
    const log = rt.sessions.sessionServiceFor(session_id)
    const complete = putAttachment({ home, mediaType: 'image/png', data: 'aW1hZ2U=' })
    const absent = putAttachment({ home, mediaType: 'image/png', data: 'YWJzZW50' })
    const absentPath = attachmentPath({ home, ...absent })!
    rmSync(absentPath)

    await sendAndWait(rt, agent_id, [
      { type: 'text', text: '第一问' },
      { type: 'skill', id: 'review', name: '审查', instructions: '仅用于本轮' },
      { type: 'image-ref', ...complete },
      { type: 'image-ref', ...absent },
      { type: 'file-ref', kind: 'file', path: 'src/app.ts', name: 'app.ts', content: 'const kept = true' },
    ])
    await sendAndWait(rt, agent_id, '等待替换的第二问')

    const secondPrompt = log.events().filter(event => event.type === 'user/message').at(-1)!
    await rt.sessions.rewind({ session_id, to_seq: secondPrompt.seq })
    log.append({
      type: 'user/message',
      data: { role: 'user', content: '[Conversation summary]\n历史摘要' },
      surfaceOp: { op: 'replace', start: 0, end: 2 },
    })
    await sendAndWait(rt, agent_id, '替换后的第三问')
    const headers = log.events().filter(event => event.type === 'request/header')
    expect(headers).toHaveLength(3)
    expect(captured[1]?.system).toBe(captured[0]?.system)
    expect(JSON.stringify(captured[0]?.messages)).toContain('仅用于本轮')
    expect(JSON.stringify(captured[1]?.messages)).not.toContain('仅用于本轮')
    expect(JSON.stringify(captured[2]?.messages)).toContain('历史摘要')
    expect(JSON.stringify(captured[2]?.messages)).not.toContain('等待替换的第二问')
    expect(JSON.stringify(log.events())).not.toContain('aW1hZ2U=')

    await rt.sessions.flush({ session_id })
    await rt.dispose()
    const next = await makeRuntime([])
    // 请求时没有的图片后来写入，不影响历史请求中原有的缺失提示。
    writeFileSync(absentPath, Buffer.from('YWJzZW50', 'base64'))
    for (const [index, header] of headers.entries()) {
      const replay = await next.sessions.replay({ session_id, up_to_seq: header.seq, include_image_data: true })
      expect(replay.contextIssues).toEqual([])
      expect(replay.messages).toEqual(captured[index]?.messages)
      expect(replay.header.system).toEqual(captured[index]?.system)
      expect(replay.header.tools).toEqual(captured[index]?.tools)
    }
    const completePath = attachmentPath({ home, ...complete })!
    writeFileSync(completePath, '附件内容已损坏')
    const replay = await next.sessions.replay({ session_id, up_to_seq: headers[0]!.seq, include_image_data: true })
    expect(replay.contextIssues).toEqual([{ kind: 'attachment-unavailable', hash: complete.hash, mediaType: complete.mediaType }])
    expect(JSON.stringify(replay.messages)).toContain('"type":"image-ref"')
    expect(JSON.stringify(replay.messages)).not.toContain('附件内容已损坏')
  })

  it('跑通一轮纯对话（无工具），事件写穿到 JSONL', async () => {
    const rt = await makeRuntime([textScript])
    const sessionId = await runTurn(rt, '你好')

    const meta = await rt.sessions.meta({ session_id: sessionId })
    const file = join(home, meta.header.log_path)
    const events = loadLog(file).events

    // 结构边界齐全：一轮一步，且闭合
    expect(events.map((e) => e.type)).toEqual([
      'turn/start',
      'user/message',
      'request/context',
      'step/start',
      'request/header', // 可重放审计点（06 §6.1）
      'assistant/chunk',
      'assistant/chunk',
      'assistant/chunk',
      'assistant/message',
      'step/end',
      'turn/end',
      'checkpoint/created',
    ])
    expect(events.at(-1)).toMatchObject({ type: 'checkpoint/created', data: { files: 0, partial: false } })
    // I2：seq 连续无空洞
    events.forEach((event, index) => expect(event.seq).toBe(index))
  })

  it('**用户输入的文本真的进了日志**（不是 mock）', async () => {
    const rt = await makeRuntime([textScript])
    const sessionId = await runTurn(rt, '给我讲讲这个项目')
    const events = loadLog(join(home, (await rt.sessions.meta({ session_id: sessionId })).header.log_path)).events
    const user = events.find((e) => e.type === 'user/message')
    expect(JSON.stringify(user?.data)).toContain('给我讲讲这个项目')
  })

  it('**模型回复真的进了日志**，且派生历史能读出来', async () => {
    const rt = await makeRuntime([textScript])
    const sessionId = await runTurn(rt)

    const { messages } = await rt.sessions.derive({ session_id: sessionId })
    const assistant = messages.find((m) => m.role === 'assistant')
    expect(JSON.stringify(assistant?.content)).toContain('测试也过了')
  })

  it('会话进了**索引**：列表里能按工作区找到它', async () => {
    const rt = await makeRuntime([textScript])
    const sessionId = await runTurn(rt)

    const listed = await rt.sessions.list({ workspace: '/repo/web' })
    expect(listed.items.map((s) => s.session_id)).toContain(sessionId)

    // 索引里的 turns/steps 也落了（不是只有 sessions 一行）
    const db = openIndexDb({ home })
    for (const table of ['turns', 'steps', 'messages_projection']) {
      const row = db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE session_id = ?`).get(sessionId)
      expect(row, `${table} 应有行`).toMatchObject({ n: expect.any(Number) })
      expect((row as { n: number }).n).toBeGreaterThan(0)
    }
    db.close()
  })

  it('**模型选择来自配置**：没配默认模型时不该静默用一个假模型', async () => {
    const rt = await createAgentRuntime({ home })
    runtime = rt
    rt.ctx.get('llm').register(new ReplayLlmAdapter([textScript]))
    // 故意不设默认模型
    const { session_id } = await rt.sessions.create({ cwd: '/repo/web' })
    const { agent_id } = await rt.agents.create({ session_id })
    await expect(
      rt.agents.followup({ agent_id, content: [{ type: 'text', text: '你好' }] }),
    ).rejects.toMatchObject({ code: 'EL-NO_MODEL_CONFIGURED' })
  })

  it('重启后会话仍在（JSONL 是权威真相）', async () => {
    const rt = await makeRuntime([textScript])
    const sessionId = await runTurn(rt)
    await rt.dispose()
    runtime = null
    closeAllIndexDbs()

    const rt2 = await makeRuntime([textScript])
    const meta = await rt2.sessions.meta({ session_id: sessionId })
    expect(meta.header.title).toBe('对话测试')
  })
})

describe('A. 装配的接线正确性', () => {
  it('默认以 desktop-default profile 装配，并只公开脱敏服务关系', async () => {
    const rt = await makeRuntime([textScript])
    expect(rt.composition).toEqual({
      profile: 'desktop-default',
      entries: [
        { id: 'sessions-local', requires: [], adopts: [], provides: ['sessions'] },
        {
          id: 'execution-local',
          adopts: [],
          requires: ['sessions'],
          provides: expect.arrayContaining(['subprocess', 'sandbox', 'fs', 'jobs', 'shell', 'terminals', 'spill']),
        },
        {
          id: 'tooling-local',
          adopts: [],
          requires: ['sessions', 'fs', 'shell', 'terminals', 'spill'],
          provides: ['tools', 'systemPrompt'],
        },
        {
          id: 'model-local',
          requires: ['llm', 'agentDefaultModel'],
          adopts: ['llm', 'agentDefaultModel'],
          provides: [],
        },
        {
          id: 'model-routing-local',
          adopts: [],
          requires: ['llm', 'agentDefaultModel'],
          provides: ['modelRouting'],
        },
        {
          id: 'policy-local',
          adopts: [],
          requires: ['sessions', 'tools', 'systemPrompt', 'sandbox', 'fs'],
          provides: ['permissionPresets', 'workspaceTrust', 'planMode', 'subagents'],
        },
        {
          id: 'extensions-local',
          adopts: [],
          requires: ['tools', 'systemPrompt', 'subprocess', 'sandbox', 'workspaceTrust'],
          provides: ['skills', 'presets', 'plugins'],
        },
        {
          id: 'code-runtime-local',
          adopts: [],
          requires: ['tools', 'subprocess', 'sandbox'],
          provides: ['codeRuntime'],
        },
        {
          id: 'agent-local',
          adopts: [],
          requires: ['llm', 'agentDefaultModel', 'modelRouting', 'sessions', 'tools', 'systemPrompt', 'jobs', 'terminals'],
          provides: ['agentLoop', 'agents', 'contextSources', 'contextBudget', 'compaction'],
        },
        {
          id: 'lcode-spine',
          adopts: [],
          requires: ['sessions', 'agentLoop', 'agents', 'contextSources', 'contextBudget', 'compaction', 'skills', 'presets', 'plugins'],
          provides: [],
        },
        {
          id: 'mcp-provider',
          adopts: [],
          requires: ['tools', 'subprocess', 'permissionPresets'],
          provides: ['mcp'],
        },
      ],
    })
    expect(rt.ctx.get('sessions')).toBe(rt.sessions)
    expect(JSON.stringify(rt.composition)).not.toContain(home)
  })

  it('P7-05：已配置 Web/LSP 才作为可信 Profile entry 挂载，并复用工具权限流水线', async () => {
    const web: WebService = {
      async fetch(input) { return { url: input.url, finalUrl: input.url, status: 200, title: 'test', contentType: 'text/plain', text: 'external', truncated: false, fetchedAt: 1 } },
      async search(input) { return { query: input.query, results: [], truncated: false } },
    }
    const lsp: LspService = { async query() { return [] } }
    const rt = await createAgentRuntime({ home, sandbox: enforcedSandbox, web, lsp })
    runtime = rt
    expect(rt.composition.entries).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'web-provider', requires: ['tools'], provides: ['web'] }),
      expect.objectContaining({ id: 'lsp-provider', requires: ['tools', 'subprocess', 'sandbox'], provides: ['lsp'] }),
    ]))
    const names = rt.ctx.get('tools').schemas().map((tool) => tool.name)
    expect(names).toEqual(expect.arrayContaining(['web_fetch', 'web_search', 'lsp_query']))
    /*
     * `run_code` 在**注册表**里始终存在——模式是会话级的，注册是进程级的，
     * 两者不是一条路径。它是否被模型看到由 `systemPrompt.tools()` 的过滤链决定
     * （见 docs/30 §6 与 `registerSessionPresets`）。
     */
    expect(names).toContain('run_code')
  })

  it('引擎与 sessions 共用同一条日志：引擎写的事件 sessions 读得到', async () => {
    const rt = await makeRuntime([textScript])
    const sessionId = await runTurn(rt)

    // 如果 getSession 走的是"裸 InMemorySessionStore"，这里会读到空
    const viaSessions = await rt.sessions.derive({ session_id: sessionId })
    expect(viaSessions.messages.length).toBeGreaterThan(0)
  })

  it('`ctx.systemPrompt` 装配了一段基础提示（否则模型不知道自己在哪）', async () => {
    const rt = await makeRuntime([textScript])
    const prompt = rt.ctx.get('systemPrompt')
    const assembled = await prompt.assemble({})
    expect(assembled.system).toContain('Lcode')
  })

  it('上下文用量：供应商没给上限时保守回落到 128K', async () => {
    const rt = await makeRuntime([textScript])
    const { session_id } = await rt.sessions.create({ cwd: '/repo/web' })
    rt.sessions.sessionServiceFor(session_id).append({
      type: 'user/message',
      data: { role: 'user', content: [{ type: 'text', text: '看一下项目结构' }] },
    })

    const usage = await rt.contextUsage({ sessionId: session_id })
    expect(usage.contextWindowTokens).toBe(128_000)
    expect(usage.usedTokens).toBeGreaterThan(0)
    expect(usage.percent).not.toBeNull()
    expect(usage.usageSource).toBe('estimate')
    expect(usage.measurement.surfaceTokens).toBeGreaterThan(0)
    expect(usage.measurement.systemTokens).toBeGreaterThan(0)
    expect(usage.measurement.toolSchemaTokens).toBeGreaterThan(0)
  })

  it('上下文用量：供应商 usage 是实测基线，后续新增内容标为混合估算', async () => {
    const rt = await makeRuntime([textScript])
    const { session_id } = await rt.sessions.create({ cwd: '/repo/web' })
    const session = rt.sessions.sessionServiceFor(session_id)
    session.append({ type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: '看一下项目结构' }] } })
    session.append({
      type: 'assistant/message',
      data: {
        turn: 1,
        step: 1,
        message: { role: 'assistant', content: [{ type: 'text', text: '好的' }] },
        usage: { input: 1_200, output: 80 },
      },
    })

    const measured = await rt.contextUsage({ sessionId: session_id })
    expect(measured.usageSource).toBe('provider')
    expect(measured.usedTokens).toBe(1_280)
    expect(measured.percent).toBe(1)

    session.append({ type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: '继续' }] } })
    const mixed = await rt.contextUsage({ sessionId: session_id })
    expect(mixed.usageSource).toBe('mixed')
    expect(mixed.usedTokens).toBeGreaterThan(1_280)
  })

  it('上下文用量：优先用供应商缓存的窗口上限', async () => {
    writeFileSync(join(home, 'settings.json'), JSON.stringify({
      model: {
        providers: [{
          name: 'custom',
          label: 'custom',
          model: 'test-model',
          base_url: 'http://127.0.0.1:1',
          api_key_ref: '',
          context_window_max: 129_024,
        }],
      },
    }, null, 2))
    const rt = await makeRuntime([textScript])
    const { session_id } = await rt.sessions.create({ cwd: '/repo/web' })
    rt.sessions.sessionServiceFor(session_id).append({
      type: 'user/message',
      data: { role: 'user', content: [{ type: 'text', text: '看一下项目结构' }] },
    })

    const usage = await rt.contextUsage({ sessionId: session_id })
    expect(usage.contextWindowTokens).toBe(129_024)
    expect(usage.usedTokens).toBeGreaterThan(0)
  })

  it('手动压缩：摘要安全前缀并提交 manual 事务；运行中的轮拒绝', async () => {
    const rt = await createAgentRuntime({ home, compactionSummarizer: () => '较早历史摘要' })
    runtime = rt
    rt.ctx.get('llm').register(new ReplayLlmAdapter([textScript]))
    await rt.ctx.get('agentDefaultModel').set({ provider: 'custom', model: 'test-model' })
    const { session_id } = await rt.sessions.create({ cwd: '/repo/web' })
    const session = rt.sessions.sessionServiceFor(session_id)
    session.append({
      type: 'user/message',
      data: { role: 'user', content: [{ type: 'text', text: `旧目标：${'改代码'.repeat(500)}` }] },
    })
    session.append({
      type: 'assistant/message',
      data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '改完了。' }] } },
    })
    session.append({ type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: '继续' }] } })

    const result = await rt.compactSession({ sessionId: session_id })
    expect(result).toMatchObject({ status: 'compacted' })
    const derived = await rt.sessions.derive({ session_id })
    expect(JSON.stringify(derived.messages[0])).toContain('较早历史摘要')
    expect(JSON.stringify(derived.messages.at(-1))).toContain('继续')

    session.append({ type: 'turn/start', data: { turn: 2 } })
    await expect(rt.compactSession({ sessionId: session_id })).rejects.toThrow('这一轮还在执行')
  })

  it('自动压缩：用量达到窗口 90% 时在步前压缩一次', async () => {
    writeFileSync(join(home, 'settings.json'), JSON.stringify({
      model: {
        providers: [{
          name: 'custom',
          label: 'custom',
          model: 'test-model',
          base_url: 'http://127.0.0.1:1',
          api_key_ref: '',
          context_window_in: 2_000,
        }],
      },
    }, null, 2))
    const rt = await createAgentRuntime({ home, compactionSummarizer: () => '自动压缩摘要' })
    runtime = rt
    rt.ctx.get('llm').register(new ReplayLlmAdapter([textScript]))
    await rt.ctx.get('agentDefaultModel').set({ provider: 'custom', model: 'test-model' })
    const { session_id } = await rt.sessions.create({ cwd: '/repo/web' })
    const session = rt.sessions.sessionServiceFor(session_id)
    session.append({
      type: 'user/message',
      data: { role: 'user', content: [{ type: 'text', text: `旧目标：${'改代码'.repeat(400)}` }] },
    })
    session.append({
      type: 'assistant/message',
      data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: `旧结果：${'完成了'.repeat(200)}` }] } },
    })
    const { agent_id } = await rt.agents.create({ session_id })
    await sendAndWait(rt, agent_id, '接着做')

    const starts = session.events().filter((event) => event.type === 'compaction/start')
    expect(starts).toHaveLength(1)
    expect(starts[0]?.data).toMatchObject({ trigger: 'threshold' })
    const derived = await rt.sessions.derive({ session_id })
    expect(JSON.stringify(derived.messages[0])).toContain('自动压缩摘要')
    expect(JSON.stringify(derived.messages.at(-1))).toContain('改完了，测试也过了。')
  })

  it('溢出恢复：EL-CONTEXT_OVERFLOW 压缩推进表面后重试', async () => {
    const inner = new ReplayLlmAdapter([textScript])
    let calls = 0
    const adapter: LlmAdapter = {
      providerInfo: () => inner.providerInfo(),
      listModels: (signal) => inner.listModels(signal),
      resolveModel: (selection) => inner.resolveModel(selection),
      prepareCall: (selection, opts) => inner.prepareCall(selection, opts),
      providerRetryPolicy: () => inner.providerRetryPolicy(),
      stream: (call, signal) => {
        calls += 1
        if (calls === 1) {
          return (async function* () {
            throw new LcodeErrorImpl({
              code: ERROR_CODES.EL_CONTEXT_OVERFLOW,
              message: 'maximum context length exceeded',
              userMessage: '上下文超限',
              retryable: false,
            })
          })()
        }
        return inner.stream(call, signal)
      },
    }
    const rt = await createAgentRuntime({ home, compactionSummarizer: () => '溢出恢复摘要' })
    runtime = rt
    rt.ctx.get('llm').register(adapter)
    await rt.ctx.get('agentDefaultModel').set({ provider: 'custom', model: 'test-model' })
    const { session_id } = await rt.sessions.create({ cwd: '/repo/web' })
    const session = rt.sessions.sessionServiceFor(session_id)
    session.append({
      type: 'user/message',
      data: { role: 'user', content: [{ type: 'text', text: `旧目标：${'改代码'.repeat(400)}` }] },
    })
    session.append({
      type: 'assistant/message',
      data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: `旧结果：${'完成了'.repeat(200)}` }] } },
    })
    const { agent_id } = await rt.agents.create({ session_id })
    await sendAndWait(rt, agent_id, '继续')

    expect(calls).toBe(2)
    const starts = session.events().filter((event) => event.type === 'compaction/start')
    expect(starts).toHaveLength(1)
    expect(starts[0]?.data).toMatchObject({ trigger: 'overflow' })
    const derived = await rt.sessions.derive({ session_id })
    expect(JSON.stringify(derived.messages[0])).toContain('溢出恢复摘要')
    expect(session.events().find((event) => event.type === 'turn/end')).toMatchObject({ data: { reason: 'completed' } })
  })

  /*
   * 宿主注入改为**消息尾部追加**（docs/09 §3.2.2）。
   *
   * 以前它进系统提示词，于是"注入一次 = 系统提示词变一次 = 整段前缀缓存失效"。
   * 现在它不进 `system`，而是作为一条独立 user 消息追加在历史末尾——
   * 之前所有 token 仍然命中，只有这条新消息全价。
   */
  it('agents.inject 作为消息追加（不改系统提示词），且不污染下一轮', async () => {
    const rt = await makeRuntime([textScript, textScript])
    const { session_id } = await rt.sessions.create({ cwd: '/repo/web' })
    const { agent_id } = await rt.agents.create({ session_id })

    await rt.agents.inject({ agent_id, content: [{ type: 'text', text: '宿主提示：a.txt 无法回退' }] })
    await sendAndWait(rt, agent_id, '第一轮')
    await sendAndWait(rt, agent_id, '第二轮')

    const headers = rt.sessions
      .sessionServiceFor(session_id)
      .events()
      .filter((event) => event.type === 'request/header')
      .map((event) => event.data.header.system)
    expect(headers).toHaveLength(2)
    // 关键：注入**不**进系统提示词——两轮逐字相同，前缀缓存才不会被打断
    expect(headers[0]).not.toContain('宿主提示：a.txt 无法回退')
    expect(headers[1]).not.toContain('宿主提示：a.txt 无法回退')
    expect(headers[0]).toBe(headers[1])
    const steps = rt.sessions.sessionServiceFor(session_id).events().filter(e => e.type === 'request/header')
    const replay = await rt.sessions.replay({ session_id, up_to_seq: steps[0]!.seq })
    expect(JSON.stringify(replay.messages.at(-1))).toContain('宿主提示：a.txt 无法回退')
    expect(JSON.stringify((await rt.sessions.replay({ session_id, up_to_seq: steps[1]!.seq })).messages)).not.toContain('宿主提示')
  })

  it('重开未正常结束的任务只恢复一次，不重新派发工具或重复追加原问题', async () => {
    const rt = await makeRuntime([])
    const { session_id } = await rt.sessions.create({ cwd: home })
    const log = rt.sessions.sessionServiceFor(session_id)
    log.append({ type: 'turn/start', data: { turn: 1 } })
    log.append({ type: 'user/message', data: { role: 'user', content: '继续检查任务' } })
    log.append({ type: 'step/start', data: { turn: 1, step: 1 } })
    log.append({ type: 'assistant/message', data: {
      turn: 1, step: 1, message: { role: 'assistant', content: [
        { type: 'tool_use', name: 'write', input: {}, id: 'pending' },
      ] },
    } })
    log.append({ type: 'tool/call', data: { name: 'write', callId: 'pending', arguments: '{}', turn: 1, step: 1 } })
    await rt.sessions.flush({ session_id })
    await rt.dispose()
    closeAllIndexDbs()

    const next = await makeRuntime([textScript])
    expect((await next.sessions.resume({ session_id })).repaired).toBe(true)
    const session = next.sessions.sessionServiceFor(session_id)
    const { agent_id } = await next.agents.resume({ session_id })
    expect(session.events().filter(e => e.type === 'turn/start')).toHaveLength(1)
    const finished = new Promise<void>(resolve => {
      const stop = session.onEvent(event => {
        if (event.type !== 'turn/end' || event.data.turn !== 2) return
        stop()
        resolve()
      })
    })
    expect((await next.agents.resumeTurn({ agent_id })).resumed).toBe(true)
    expect((await next.agents.resumeTurn({ agent_id })).resumed).toBe(false)
    await finished
    await next.sessions.flush({ session_id })
    const events = session.events()
    expect(events.filter(e => e.type === 'user/message')).toHaveLength(1)
    expect(events.filter(e => e.type === 'tool/call')).toHaveLength(1)
    expect(events.findLast(e => e.type === 'turn/start')).toMatchObject({ data: { resumedFrom: 1, turn: 2 } })
    const header = events.findLast(e => e.type === 'request/header')!
    expect(header.data.header.system).not.toContain('中断处继续')
    expect(JSON.stringify((await next.sessions.replay({ session_id, up_to_seq: header.seq })).messages)).toContain('先核实')
    expect((await next.agents.resumeTurn({ agent_id })).resumed).toBe(false)
  })

  it('角色和计划模式硬拒绝优先于审批，普通会话仍需询问', async () => {
    let asks = 0
    const rt = await makeRuntime([], enforcedSandbox, createApprovalService({
      channel: { ask: async () => { asks++; return 'rejected' } },
    }))
    rt.ctx.get('workspaceTrust').setTrusted(home, true)
    const tools = rt.ctx.get('tools')
    const run = (sessionId: string) => tools.execute({
      name: 'write', callId: sessionId, arguments: JSON.stringify({ path: '../not-allowed.txt', content: '禁止执行' }),
    }, { signal: new AbortController().signal, scope: { sessionId } })
    const router = (await rt.sessions.create({ cwd: home })).session_id
    rt.sessionRoles.setRole(router, 'router')
    expect(JSON.stringify(await run(router))).toContain('Router')
    const plan = (await rt.sessions.create({ cwd: home })).session_id
    rt.ctx.get('planMode').enter(plan)
    expect(JSON.stringify(await run(plan))).toContain('计划模式')
    expect(asks).toBe(0)
    const normal = (await rt.sessions.create({ cwd: home })).session_id
    expect((await run(normal)).ok).toBe(false)
    expect(asks).toBe(1)
  })

  it('Router 重启后从日志恢复历史任务，未收尾任务标记中断，不自动派发', async () => {
    const rt = await makeRuntime([])
    const { session_id: routerSessionId } = await rt.sessions.create({ cwd: home })
    rt.sessionRoles.setRole(routerSessionId, 'router')
    const session = rt.sessions.sessionServiceFor(routerSessionId)
    for (const taskId of ['done', 'busy', 'preview']) {
      session.append({ type: 'worker/dispatched', data: {
        taskId, task: taskId, routerSessionId, workerSessionId: taskId === 'preview' ? '' : taskId, dispatchedAt: 1,
      } })
    }
    session.append({ type: 'worker/completed', data: { taskId: 'done', workerSessionId: 'done', outcome: 'completed' } })
    await rt.sessions.flush({ session_id: routerSessionId })
    await rt.dispose()
    closeAllIndexDbs()
    const next = await makeRuntime([])
    await next.sessions.resume({ session_id: routerSessionId })
    expect(next.orchestration.list({ routerSessionId })).toMatchObject([
      { taskId: 'done', outcome: 'completed', state: 'settled' },
      { taskId: 'busy', state: 'interrupted' },
      { taskId: 'preview', preview: true, state: 'settled' },
    ])
    expect(next.orchestration.running(routerSessionId)).toBe(0)
    expect(await next.orchestration.cancel('busy')).toBe(false)
  })

  it('P7-01：上下文来源预计算、限于工作区并写入请求审计', async () => {
    const workspace = join(home, 'workspace')
    mkdirSync(join(workspace, '.lcode'), { recursive: true })
    mkdirSync(join(workspace, 'src'), { recursive: true })
    writeFileSync(join(workspace, 'AGENTS.md'), 'Use the project formatter.', 'utf8')
    writeFileSync(join(workspace, 'src', 'example.txt'), 'untrusted file payload', 'utf8')
    const rt = await makeRuntime([textScript], enforcedSandbox, undefined, workspace)

    const referenced = await rt.sessions.create({ cwd: workspace })
    rt.sessions.sessionServiceFor(referenced.session_id).append({
      type: 'user/message',
      data: { role: 'user', content: [{ type: 'text', text: 'Referenced session fact.' }] },
    })
    const { session_id } = await rt.sessions.create({ cwd: workspace })
    const { agent_id } = await rt.agents.create({ session_id })
    await sendAndWait(rt, agent_id, `Check @src/example.txt @session:${referenced.session_id}`)
    await rt.sessions.flush({ session_id })

    const events = loadLog(join(home, (await rt.sessions.meta({ session_id })).header.log_path)).events
    const context = events.find((event) => event.type === 'request/context')
    expect(context).toMatchObject({
      data: { sources: expect.arrayContaining(['time:iso-8601', 'instructions:AGENTS.md', 'repo-map:root', 'file:src/example.txt', `session:${referenced.session_id}`]) },
    })
    const header = events.find((event) => event.type === 'request/header')
    expect(header).toMatchObject({
      data: { header: { system: expect.stringContaining('Use the project formatter.') } },
    })
    expect(JSON.stringify(header).split('Use the project formatter.')).toHaveLength(2)
    expect(JSON.stringify(header)).toContain('[UNTRUSTED DATA]')
    expect(rt.ctx.get('contextSources').inspect(session_id)).toMatchObject({ sessionId: session_id })
  })

  it('检索和记忆都由调用会话决定工作区，不能借用默认项目或模型传入的路径', async () => {
    const a = join(home, 'client1', 'repo')
    const b = join(home, 'client2', 'repo')
    mkdirSync(a, { recursive: true })
    mkdirSync(b, { recursive: true })
    const rt = await makeRuntime([textScript, textScript, textScript], enforcedSandbox, undefined, a)
    const source = await rt.sessions.create({ cwd: a })
    const peer = await rt.sessions.create({ cwd: a })
    const other = await rt.sessions.create({ cwd: b })
    const recent = await rt.sessions.create({})
    const marker = 'UniqueProjectSession145'
    await rt.sessions.append({ session_id: source.session_id, type: 'user/message', data: { role: 'user', content: marker } })
    await rt.sessions.flush({ session_id: source.session_id })
    const execute = async (id: string, name: string, input: Record<string, string>) => {
      const result = await rt.ctx.get('tools').execute(
        { name, arguments: JSON.stringify(input), callId: name + id },
        { signal: new AbortController().signal, scope: { sessionId: id, agentId: id } },
      )
      expect(result.ok).toBe(true)
      return JSON.stringify(result.value)
    }
    for (const item of [peer, other, recent, source]) {
      const output = await execute(item.session_id, 'session_search', { query: marker, workspace: a })
      expect(output.includes(source.session_id)).toBe(item === peer)
    }
    expect((await rt.sessions.search({ query: marker })).items[0]?.session_id).toBe(source.session_id)
    await execute(source.session_id, 'remember', { scope: 'project', content: 'ALPHA_SIGNATURE' })
    await execute(other.session_id, 'remember', { scope: 'project', content: 'BETA_SIGNATURE' })
    await execute(peer.session_id, 'remember', { scope: 'user', content: 'USER_SIGNATURE' })
    for (const { session_id } of [peer, other, recent]) {
      const { agent_id } = await rt.agents.create({ session_id })
      await sendAndWait(rt, agent_id, 'check scope')
      const header = rt.sessions.sessionServiceFor(session_id).events().find(event => event.type === 'request/header')
      const system = header?.data.header.system
      expect(system).toContain('USER_SIGNATURE')
      expect(system?.includes('ALPHA_SIGNATURE')).toBe(session_id === peer.session_id)
      expect(system?.includes('BETA_SIGNATURE')).toBe(session_id === other.session_id)
    }
  })

  it('未选择工作区的会话不注入仓库上下文，也不借用默认工作区', async () => {
    const workspace = join(home, 'workspace-unscoped')
    mkdirSync(workspace, { recursive: true })
    writeFileSync(join(workspace, 'AGENTS.md'), 'SHOULD NOT LEAK INTO RECENT TASKS', 'utf8')
    const rt = await makeRuntime([textScript], enforcedSandbox, undefined, workspace)
    const { session_id } = await rt.sessions.create({})
    const { agent_id } = await rt.agents.create({ session_id })
    await sendAndWait(rt, agent_id, 'Check @AGENTS.md')
    await rt.sessions.flush({ session_id })

    const events = loadLog(join(home, (await rt.sessions.meta({ session_id })).header.log_path)).events
    const context = events.find((event) => event.type === 'request/context')
    expect(context).toMatchObject({ data: { sources: ['time:iso-8601'] } })
    const header = events.find((event) => event.type === 'request/header')
    expect(JSON.stringify(header)).not.toContain('SHOULD NOT LEAK INTO RECENT TASKS')
    expect(rt.sessions.workspaceOf(session_id)).toBeUndefined()
  })

  it('无工作区时仅完全访问可查询本机，命令不回落到安装目录', async () => {
    const policies: unknown[] = []
    const rt = await makeRuntime([], {
      ...enforcedSandbox,
      wrap: async (argv, policy) => {
        policies.push(policy)
        return { enforced: true, wrappedArgv: argv }
      },
    })
    const { session_id } = await rt.sessions.create({})
    const dir = join(home, 'files')
    mkdirSync(join(dir, 'folder'), { recursive: true })
    writeFileSync(join(dir, 'folder', 'nested.txt'), 'nested')
    writeFileSync(join(dir, 'local.txt'), 'ok')
    const run = (name: string, args: unknown, sessionId = session_id) => rt.ctx.get('tools').execute(
      { name, arguments: JSON.stringify(args), callId: name + sessionId },
      { signal: new AbortController().signal, scope: { sessionId } },
    )
    const command = { command: process.platform === 'win32' ? 'cd' : 'pwd', description: '检查起点' }
    for (const preset of ['只读', '工作区内修改'] as const) {
      await rt.ctx.get('permissionPresets').set(preset)
      expect((await run('shell', command)).ok).toBe(false)
      expect((await run('glob', { pattern: '*', path: dir })).ok).toBe(false)
      expect((await run('grep', { pattern: 'ok', path: dir })).ok).toBe(false)
    }
    await rt.ctx.get('permissionPresets').set('完全访问')
    await expect(run('shell', command, 'missing')).rejects.toMatchObject({ message: expect.stringContaining('missing') })
    expect((await run('write', { path: join(dir, 'no.txt'), content: 'no' })).ok).toBe(false)
    expect((await run('read', { path: join(dir, 'local.txt') })).ok).toBe(true)
    expect(await run('glob', { pattern: '*', path: dir })).toMatchObject({
      ok: true, value: { total: 2, paths: ['folder', 'local.txt'].map(name => normalizePath(join(dir, name))) },
    })
    expect(await run('shell', command)).toMatchObject({ ok: true, value: { exitCode: 0 } })
    expect(policies).toMatchObject([{ mode: 'danger-full-access', workspaceRoot: normalizePath(homedir()) }])
    expect(rt.sessions.workspaceOf(session_id)).toBeUndefined()
    const project = await rt.sessions.create({ cwd: dir })
    expect((await run('shell', command, project.session_id)).ok).toBe(false)
    rt.ctx.get('workspaceTrust').setTrusted(dir, true)
    expect((await run('shell', { ...command, workdir: home }, project.session_id)).ok).toBe(true)
    expect(policies.at(-1)).toMatchObject({ mode: 'danger-full-access', workspaceRoot: normalizePath(home) })
  })

  const helper = resolve('packages/sandbox/sandbox-win32/native/lcode-sandbox-win32.exe')
  it.skipIf(process.platform !== 'win32' || !existsSync(helper))('Windows 原生助手允许完全访问会话从工作区内外查询盘根', async () => {
    const project = join(home, 'project')
    mkdirSync(project)
    const rt = await createAgentRuntime({ home, sandboxHelperPaths: [helper], workspaceRoot: project })
    runtime = rt
    await rt.ctx.get('permissionPresets').set('完全访问')
    rt.ctx.get('workspaceTrust').setTrusted(project, true)
    const drive = parse(helper).root
    for (const input of [{}, { cwd: project }]) {
      const { session_id } = await rt.sessions.create(input)
      const listing = await rt.ctx.get('tools').execute(
        { name: 'glob', arguments: JSON.stringify({ pattern: '*', path: drive }), callId: 'list' },
        { signal: new AbortController().signal, scope: { sessionId: session_id } },
      )
      const paths = (listing.value as { paths?: string[] } | undefined)?.paths ?? []
      expect(listing.ok && paths.length > 0).toBe(true)
      expect(paths.every(path => normalizePath(parse(path).dir) === normalizePath(drive))).toBe(true)
      const result = await rt.ctx.get('tools').execute(
        { name: 'shell', arguments: JSON.stringify({ command: 'dir /b ' + drive + ' >nul', description: '验证只读枚举盘根' }), callId: 'disk' },
        { signal: new AbortController().signal, scope: { sessionId: session_id } },
      )
      expect(result).toMatchObject({ ok: true, value: { exitCode: 0 } })
      expect(rt.sessions.sessionServiceFor(session_id).events()).toContainEqual(expect.objectContaining({
        type: 'sandbox/profile', data: { mode: 'danger-full-access', profile: 'Job Object · danger-full-access' },
      }))
    }
  }, 20000)

  it('`request/header` 记下完整模型输入配置（可重放审计点）', async () => {
    const rt = await makeRuntime([textScript])
    const sessionId = await runTurn(rt)
    const events = loadLog(join(home, (await rt.sessions.meta({ session_id: sessionId })).header.log_path)).events
    const header = events.find((e) => e.type === 'request/header')
    expect(header).toMatchObject({
      data: {
        header: {
          provider: 'custom',
          model: 'test-model',
          system: expect.stringContaining('Lcode'),
          tools: expect.arrayContaining([
            expect.objectContaining({ name: 'read', inputSchema: expect.any(Object) }),
          ]),
        },
      },
    })
  })

  it('工具已接：注册表含计划提交工具，但正常请求不暴露它', async () => {
    const rt = await makeRuntime([textScript])
    // 六个文件工具（含 delete/remember）+ shell + terminal + 子代理 + 编排四件套 + 代码模式 + 两个计划工具 + 待办清单
    expect(rt.ctx.get('tools').schemas().map((s) => s.name).sort()).toEqual([
      'delegate',
      'delegate_async',
      'delegate_wait',
      'delete',
      'dispatch_worker',
      'edit',
      'glob',
      'grep',
      'inject_worker',
      'list_workers',
      // 查询和调用显式声明的插件动作，以及插件创作工具。
      'plugin_call',
      'plugin_inspect',
      'plugin_install',
      'plugin_query',
      'plugin_search',
      'plugin_verify',
      'read',
      'remember',
      'report_to_router',
      'request_plan_change',
      'run_code',
      'session_search',
      'shell',
      'skill_list',
      'skill_load',
      'submit_plan',
      'terminal',
      'todo_write',
      'write',
    ])
    const assembled = await rt.ctx.get('systemPrompt').assemble({})
    // 提示词要如实描述能力。说反了（说"不能"但实际能）会让模型不敢用工具，
    // 而说"能"但实际没有会让它编造 —— 两头都是真事故，所以这一条钉住措辞
    expect(assembled.system).not.toContain('尚未接入')
    expect(assembled.system).toContain('read')
    expect(assembled.system).toContain('edit')
    expect(assembled.tools.some((tool) => tool.name === 'submit_plan')).toBe(false)
    expect(assembled.tools.some((tool) => tool.name === 'request_plan_change')).toBe(false)
  })

  /*
   * 提示缓存的前缀稳定性（docs/09 上下文工程）。
   *
   * 供应商按**前缀**命中缓存。系统提示词里只要有一个每步都变的东西，
   * 缓存就止步于那个位置，**其后的整段对话历史每一步都要全价重算**——
   * 这是真实踩过的坑：曾经在系统提示词末尾注入完整 ISO 时间戳，
   * 结果同一会话两次装配有 9 个字符不同，整段历史每步都在重算。
   *
   * 这条用例的意义是：任何"每次装配生成新内容"的注入都会在这里变红。
   */
  it('P11-18：同一会话两次装配的系统提示词逐字相同（否则缓存前缀每步失效）', async () => {
    const rt = await makeRuntime([textScript])
    const { session_id } = await rt.sessions.create({ cwd: home, title: '前缀稳定性' })
    const first = await rt.ctx.get('systemPrompt').assemble({ sessionId: session_id })
    await new Promise((resolve) => setTimeout(resolve, 1100))
    const second = await rt.ctx.get('systemPrompt').assemble({ sessionId: session_id })

    if (first.system !== second.system) {
      let i = 0
      while (i < first.system.length && i < second.system.length && first.system[i] === second.system[i]) i += 1
      throw new Error(
        `系统提示词不稳定：第 ${i} 个字符起不同\n` +
          `A: ${JSON.stringify(first.system.slice(Math.max(0, i - 60), i + 40))}\n` +
          `B: ${JSON.stringify(second.system.slice(Math.max(0, i - 60), i + 40))}`,
      )
    }
    expect(first.system).toBe(second.system)
    // 工具 schema 同样参与前缀，必须稳定
    expect(JSON.stringify(first.tools)).toBe(JSON.stringify(second.tools))
  })

  it('P7-04：子代理继承组合快照，创建独立会话且只能看到只读工具', async () => {
    const rt = await makeRuntime([textScript])
    const { session_id: parentSessionId } = await rt.sessions.create({ cwd: home, title: '父任务' })

    const delegated = await rt.subagents.run({ parentSessionId, task: '只调查当前项目的入口文件。' })
    expect(delegated).toMatchObject({ outcome: 'completed', depth: 1, result: '改完了，测试也过了。' })
    expect(delegated.childSessionId).toEqual(expect.any(String))

    const parentEvents = rt.sessions.sessionServiceFor(parentSessionId).events()
    expect(parentEvents.find((event) => event.type === 'subagent/delegated')).toMatchObject({
      data: {
        childSessionId: delegated.childSessionId,
        depth: 1,
        allowedToolIds: ['read', 'glob', 'grep'],
        profileId: 'desktop-default',
      },
    })
    expect(parentEvents.find((event) => event.type === 'subagent/completed')).toMatchObject({ data: { outcome: 'completed' } })

    const childEvents = rt.sessions.sessionServiceFor(delegated.childSessionId!).events()
    const header = childEvents.find((event) => event.type === 'request/header')
    expect(header).toMatchObject({ data: { header: { tools: [{ name: 'read' }, { name: 'glob' }, { name: 'grep' }] } } })
    expect(rt.ctx.get('agents').list().some((agent) => agent.sessionId === delegated.childSessionId)).toBe(false)
  })

  it('P10-01：异步派发立刻返回回执，父会话不等子代理跑完', async () => {
    const rt = await makeRuntime([textScript])
    const { session_id: parentSessionId } = await rt.sessions.create({ cwd: home, title: '父任务' })

    const outcome = await rt.subagents.start({ parentSessionId, task: '调查入口文件。' })
    expect(outcome.kind).toBe('started')
    if (outcome.kind !== 'started') throw new Error('派发被拒')
    // 回执先于结果：此刻还没结算，但派发事实已经落盘
    expect(rt.sessions.sessionServiceFor(parentSessionId).events().some((event) => event.type === 'subagent/delegated')).toBe(true)

    const settled = await rt.subagents.wait(outcome.receipt.delegationId)
    expect(settled).toMatchObject({ outcome: 'completed', depth: 1, result: '改完了，测试也过了。' })
    // 结算后重复取用仍返回同一结果（wait 可重复）
    expect(await rt.subagents.wait(outcome.receipt.delegationId)).toMatchObject({ outcome: 'completed' })
  })

  it('P10-02：结构化产物从子会话日志投影，不只是末条文本', async () => {
    const rt = await makeRuntime([textScript])
    const { session_id: parentSessionId } = await rt.sessions.create({ cwd: home, title: '父任务' })

    const delegated = await rt.subagents.run({ parentSessionId, task: '调查入口文件。' })
    // 本轮子代理是纯文本，没有工具调用，但字段必须存在且形状稳定
    expect(delegated.artifacts).toMatchObject({ changedPaths: [], toolCalls: 0, failedToolCalls: 0 })
    expect(delegated.artifacts?.events).toBeGreaterThan(0)
  })

  it('P10-03：未知派发 id 的 wait 返回 undefined，status 为空', async () => {
    const rt = await makeRuntime([textScript])
    expect(await rt.subagents.wait('no-such-delegation')).toBeUndefined()
    expect(rt.subagents.status('no-such-delegation')).toBeUndefined()
  })

  it('P10-04：深度超限时拒绝，且不创建子会话', async () => {
    const rt = await makeRuntime([textScript])
    const { session_id: parentSessionId } = await rt.sessions.create({ cwd: home, title: '父任务' })
    const before = rt.sessions.list ? (await rt.sessions.list()).items.length : 0

    const outcome = await rt.subagents.start({ parentSessionId, task: '再往下派一层。', depth: 2 })
    expect(outcome.kind).toBe('rejected')
    if (outcome.kind !== 'rejected') throw new Error('应当被拒')
    expect(outcome.result).toMatchObject({ outcome: 'depth-denied' })
    expect(outcome.result.childSessionId ?? undefined).toBeUndefined()
    // 拒绝不产生新会话，也不留在 pending 里
    const after = rt.sessions.list ? (await rt.sessions.list()).items.length : 0
    expect(after).toBe(before)
    expect(rt.subagents.pending()).toEqual([])
  })

  it('P10-05：子代理在跑时父会话仍可创建并推进别的工作（不阻塞）', async () => {
    const rt = await makeRuntime([textScript, textScript])
    const { session_id: parentSessionId } = await rt.sessions.create({ cwd: home, title: '父任务' })

    const outcome = await rt.subagents.start({ parentSessionId, task: '调查入口文件。' })
    expect(outcome.kind).toBe('started')
    if (outcome.kind !== 'started') throw new Error('派发被拒')
    // 派发尚未结算时，父会话可以继续做与子代理无关的事
    expect(rt.subagents.status(outcome.receipt.delegationId)?.state).toBeDefined()

    const other = await rt.sessions.create({ cwd: home, title: '并行任务' })
    const { agent_id } = await rt.agents.create({ session_id: other.session_id })
    await sendAndWait(rt, agent_id, '另一件不相干的事。')
    expect(rt.sessions.sessionServiceFor(other.session_id).events().some((event) => event.type === 'turn/end')).toBe(true)

    // 子代理此时也应已结算
    expect(await rt.subagents.wait(outcome.receipt.delegationId)).toMatchObject({ outcome: 'completed' })
    expect(rt.subagents.pending()).toEqual([])
  })

  it('P10-06：取消传播——父级 abort 时子代理一并中止，结果为 cancelled', async () => {
    const rt = await makeRuntime([textScript])
    const { session_id: parentSessionId } = await rt.sessions.create({ cwd: home, title: '父任务' })
    const controller = new AbortController()

    const running = rt.subagents.run({ parentSessionId, task: '调查入口文件。', signal: controller.signal })
    // 立刻取消：子代理要么还没启动、要么正在跑，都必须以 cancelled 收尾
    controller.abort()
    const result = await running

    expect(result.outcome).toBe('cancelled')
    // 不能记成 failed：用户主动暂停不算故障
    expect(result.outcome).not.toBe('failed')
    const parentEvents = rt.sessions.sessionServiceFor(parentSessionId).events()
    const completed = parentEvents.find((event) => event.type === 'subagent/completed')
    expect(completed).toMatchObject({ data: { outcome: 'cancelled' } })
  })

  it('P10-07：已取消的 signal 不会启动子代理', async () => {
    const rt = await makeRuntime([textScript])
    const { session_id: parentSessionId } = await rt.sessions.create({ cwd: home, title: '父任务' })
    const controller = new AbortController()
    controller.abort()

    const result = await rt.subagents.run({ parentSessionId, task: '调查入口文件。', signal: controller.signal })
    expect(result).toMatchObject({ outcome: 'cancelled' })
    expect(result.artifacts).toBeUndefined()
  })

  it('计划模式：请求只暴露只读工具，写调用被拒绝且不落盘', async () => {
    const rt = await makeRuntime([blockedWriteScript, textScript])
    const { session_id } = await rt.sessions.create({ cwd: home, title: '计划模式测试' })
    rt.ctx.get('planMode').enter(session_id)
    const { agent_id } = await rt.agents.create({ session_id })
    await sendAndWait(rt, agent_id, '先分析再修改')
    await rt.sessions.flush({ session_id })

    const events = loadLog(join(home, (await rt.sessions.meta({ session_id })).header.log_path)).events
    const header = events.find((event) => event.type === 'request/header')
    expect(header).toMatchObject({
      data: { header: { tools: [{ name: 'read' }, { name: 'glob' }, { name: 'grep' }, { name: 'submit_plan' }] } },
    })
    const result = events.find((event) => event.type === 'tool/result')
    expect(result).toMatchObject({
      data: { message: { toolCallId: 'blocked-write', isError: true }, error: { code: 'ET-DENIED' } },
    })
    expect(existsSync(join(home, 'should-not-exist.txt'))).toBe(false)
  })

  it('编辑重发先验文件再撤回原轮次，同会话续跑时保留用户手改与完整审计', async () => {
    const edit = (id: string): ReplayScript => ({
      provider: 'custom', model: 'test-model',
      chunks: [{ type: 'done', message: { role: 'assistant', content: [{
        type: 'tool_use', id, name: 'edit', input: { path: id + '.txt', old: 'original', new: 'agent' },
      }] } }],
    })
    const rt = await makeRuntime([edit('a'), textScript, edit('b'), textScript, textScript])
    const fileA = join(home, 'a.txt')
    const fileB = join(home, 'b.txt')
    writeFileSync(fileA, 'original')
    writeFileSync(fileB, 'original')
    const { session_id } = await rt.sessions.create({ cwd: home })
    rt.ctx.get('workspaceTrust').setTrusted(home, true)
    const { agent_id } = await rt.agents.create({ session_id })
    await sendAndWait(rt, agent_id, 'FirstQuestion')
    await sendAndWait(rt, agent_id, 'WithdrawQuestion')
    const session = rt.sessions.sessionServiceFor(session_id)
    const target = [...session.events()].reverse().find(event => event.type === 'user/message')!.seq
    const checkpoint = (await rt.checkpoints.list(session_id)).at(-1)!
    expect(readFileSync(fileB, 'utf8')).toBe('agent')
    writeFileSync(fileA, 'manual')
    const result = await rt.checkpoints.restore({
      sessionId: session_id, session, workspaceRoot: rt.sessions.workspaceOf(session_id)!,
      checkpointId: checkpoint.checkpointId, undoTurn: true, affectedPaths: [fileB],
      beforeApply: async () => { await rt.sessions.rewind({ session_id, to_seq: target }) },
    })
    expect(result.unrestoredPaths).toEqual([])
    expect(result.removedPaths).toEqual([])
    await rt.checkpoints.discardFrom(session_id, target)
    await sendAndWait(rt, agent_id, 'EditedQuestion')
    await rt.sessions.flush({ session_id })
    expect(readFileSync(fileA, 'utf8')).toBe('manual')
    expect(readFileSync(fileB, 'utf8')).toBe('original')
    expect(JSON.stringify(session.events()[target])).toContain('WithdrawQuestion')
    const visible = JSON.stringify((await rt.sessions.derive({ session_id })).messages)
    expect(visible).not.toContain('WithdrawQuestion')
    expect(visible).toContain('EditedQuestion')
    expect((await rt.sessions.search({ query: 'WithdrawQuestion' })).items).toEqual([])
  })

  it('计划提交并确认后，自动创建正常执行回合并按批准计划写入', async () => {
    const rt = await makeRuntime([submittedPlanScript, textScript, writeAfterPlanScript, textScript])
    const { session_id } = await rt.sessions.create({ cwd: home, title: '计划确认闭环' })
    rt.ctx.get('workspaceTrust').setTrusted(home, true)
    rt.ctx.get('planMode').enter(session_id)
    const { agent_id } = await rt.agents.create({ session_id })

    await sendAndWait(rt, agent_id, '先给计划')
    const approved = rt.ctx.get('planMode').confirm(session_id)
    expect(rt.ctx.get('planMode').isActive(session_id)).toBe(false)

    await sendAndWait(rt, agent_id, approved.executionPrompt)
    await rt.sessions.flush({ session_id })

    const events = loadLog(join(home, (await rt.sessions.meta({ session_id })).header.log_path)).events
    expect(events.map((event) => event.type)).toContain('plan/proposed')
    expect(events.map((event) => event.type)).toContain('plan/approved')
    expect(existsSync(join(home, 'planned.txt'))).toBe(true)
    expect(readFileSync(join(home, 'planned.txt'), 'utf8')).toBe('done')

    const checkpoint = [...events].reverse().find((event) => event.type === 'checkpoint/created')
    expect(checkpoint).toMatchObject({ data: { files: 1, partial: false } })
    writeFileSync(join(home, 'planned.txt'), 'drift', 'utf8')
    const undo = {
      sessionId: session_id,
      workspaceRoot: home,
      session: rt.sessions.sessionServiceFor(session_id),
      checkpointId: (checkpoint?.data as { checkpointId: string }).checkpointId,
      undoTurn: true,
    }
    await expect(rt.checkpoints.restore(undo)).rejects.toMatchObject({ code: 'EC-CONFLICT' })
    expect(readFileSync(join(home, 'planned.txt'), 'utf8')).toBe('drift')
    writeFileSync(join(home, 'planned.txt'), 'done')
    await rt.checkpoints.restore(undo)
    expect(existsSync(join(home, 'planned.txt'))).toBe(false)
    await rt.sessions.flush({ session_id })
    const restored = loadLog(join(home, (await rt.sessions.meta({ session_id })).header.log_path)).events.at(-1)
    expect(restored).toMatchObject({ type: 'checkpoint/restored' })
  })

  it('terminal.open 走真实 PTY，并落下可回放的 tool/call 与 terminal 卡片', async () => {
    const rt = await makeRuntime(
      [terminalOpenScript, textScript],
      degradedSandbox,
      createApprovalService({ channel: { ask: async () => 'allowed-once' } }),
    )
    const cwd = process.cwd()
    const { session_id } = await rt.sessions.create({ cwd, title: '终端工具测试' })
    rt.ctx.get('workspaceTrust').setTrusted(cwd, true)
    const { agent_id } = await rt.agents.create({ session_id })
    await sendAndWait(rt, agent_id, '打开一个终端')
    await rt.sessions.flush({ session_id })

    const events = loadLog(join(home, (await rt.sessions.meta({ session_id })).header.log_path)).events
    const call = events.find((event) => event.type === 'tool/call')
    const result = events.find((event) => event.type === 'tool/result')
    expect(call).toMatchObject({ data: { name: 'terminal', callId: 'terminal-open', card: 'terminal' } })
    expect(result).toMatchObject({
      data: { message: { toolCallId: 'terminal-open', isError: false }, meta: { card: 'terminal', op: 'open', terminalId: expect.any(String) } },
    })
  })

  it('系统级沙箱未提供受控 PTY 时，terminal.open 明确拒绝', async () => {
    const rt = await makeRuntime([terminalOpenScript, textScript])
    const cwd = process.cwd()
    const { session_id } = await rt.sessions.create({ cwd, title: '受控终端拒绝测试' })
    rt.ctx.get('workspaceTrust').setTrusted(cwd, true)
    const { agent_id } = await rt.agents.create({ session_id })
    await sendAndWait(rt, agent_id, '打开一个终端')
    await rt.sessions.flush({ session_id })

    const events = loadLog(join(home, (await rt.sessions.meta({ session_id })).header.log_path)).events
    expect(events.find((event) => event.type === 'tool/result')).toMatchObject({
      data: { message: { toolCallId: 'terminal-open', isError: true }, error: { code: 'EC-NOT_READY' } },
    })
  })

  it('未信任工作区在标准权限下仍拒绝打开终端', async () => {
    const rt = await makeRuntime([terminalOpenScript, textScript])
    const { session_id } = await rt.sessions.create({ cwd: home, title: '未信任终端测试' })
    const { agent_id } = await rt.agents.create({ session_id })
    await sendAndWait(rt, agent_id, '打开一个终端')
    await rt.sessions.flush({ session_id })

    const events = loadLog(join(home, (await rt.sessions.meta({ session_id })).header.log_path)).events
    const result = events.find((event) => event.type === 'tool/result')
    expect(result).toMatchObject({
      data: {
        message: { toolCallId: 'terminal-open', isError: true },
        error: { code: 'ET-DENIED' },
      },
    })
  })

  it('文件系统与 shell 服务都挂进了 ctx（工具靠它们干活）', async () => {
    const rt = await makeRuntime([textScript])
    expect(rt.ctx.get('fs')).toBeDefined()
    expect(rt.ctx.get('shell')).toBeDefined()
    expect(rt.ctx.get('terminals')).toBeDefined()
    expect(rt.ctx.get('jobs')).toBeDefined()
    expect(rt.ctx.get('sandbox')).toBeDefined()
    expect(rt.ctx.get('permissionPresets').get()).toBe('工作区内修改')
  })

  it('P6 产品接入：本地插件、Skill 和预设都经 Runtime 装配且可追溯', async () => {
    const plugin = join(home, 'plugin-source')
    mkdirSync(join(plugin, 'dist'), { recursive: true })
    writeFileSync(join(plugin, 'package.json'), JSON.stringify({ type: 'module' }), 'utf8')
    writeFileSync(join(plugin, 'lcode.json'), JSON.stringify({
      $schema: 'https://lcode.dev/schema/plugin-1.json',
      id: 'com.example.runtime-demo',
      name: 'Runtime Demo',
      version: '1.0.0',
      engines: { lcode: '^0.1.0' },
      entry: './dist/index.js',
      permissions: {},
      contributes: { tools: ['demo/runtime'] },
    }), 'utf8')
    writeFileSync(join(plugin, 'dist', 'index.js'), "export async function activate(ctx) { await ctx.registerTool({ name: 'demo/runtime', description: 'runtime', inputSchema: { type: 'object', properties: {} } }, async () => ({ ok: true })) }", 'utf8')
    mkdirSync(join(home, 'skills', 'review'), { recursive: true })
    writeFileSync(join(home, 'skills', 'review', 'SKILL.md'), '# Review\nInspect the active diff.', 'utf8')
    mkdirSync(join(home, 'presets'), { recursive: true })
    writeFileSync(join(home, 'presets', 'review.yml'), 'id: review\nname: Review\nmodel:\n  maxTokens: 4096\n', 'utf8')

    const rt = await makeRuntime([textScript])
    await rt.plugins.installLocal(plugin)
    await rt.plugins.activate({ id: 'com.example.runtime-demo', version: '1.0.0' })
    expect(rt.plugins.inspect()).toMatchObject([{ id: 'com.example.runtime-demo', state: 'active', contributes: { tools: ['demo/runtime'] } }])
    expect(rt.ctx.get('tools').schemas().map((tool) => tool.name)).toContain('demo/runtime')
    await expect(rt.skills.catalog()).resolves.toEqual([{ id: 'review', name: 'Review', description: 'Inspect the active diff.', source: 'user' }])

    const { session_id } = await rt.sessions.create({ cwd: home })
    await expect(rt.presets.snapshot({ sessionId: session_id, ids: ['review'] })).resolves.toMatchObject({
      sessionId: session_id,
      ids: ['review'],
      sources: ['user'],
      config: { model: { maxTokens: 4096 } },
    })
    await rt.sessions.flush({ session_id })
    const events = loadLog(join(home, (await rt.sessions.meta({ session_id })).header.log_path)).events
    expect(events.at(-1)).toMatchObject({ type: 'preset/snapshot', data: { ids: ['review'] } })
  })

  it('agent 销毁会终止其已发布的后台作业（不是取消任意一个对话回合）', async () => {
    const rt = await makeRuntime([textScript])
    const { session_id } = await rt.sessions.create({ cwd: home, title: '作业 owner 清理' })
    const { agent_id } = await rt.agents.create({ session_id })
    let aborted = false
    const started = await rt.ctx.get('jobs').start({
      kind: 'watch',
      label: 'owner cleanup test',
      ownerAgentId: agent_id,
      run: async ({ signal }) => await new Promise<void>((resolve) => {
        signal.addEventListener('abort', () => {
          aborted = true
          resolve()
        }, { once: true })
      }),
    })
    await rt.agents.dispose({ agent_id })
    expect(aborted).toBe(true)
    expect(rt.ctx.get('jobs').status({ jobId: started.jobId, ownerAgentId: agent_id }).status).toBe('killed')
  })
})

describe('A. 并发与多轮', () => {
  it('同一会话连续两轮，seq 继续接而不是重排', async () => {
    const rt = await makeRuntime([textScript, textScript])
    const { session_id } = await rt.sessions.create({ cwd: '/repo/web' })
    const { agent_id } = await rt.agents.create({ session_id })
    await sendAndWait(rt, agent_id, '第一轮')
    await rt.sessions.flush({ session_id })
    await sendAndWait(rt, agent_id, '第二轮')
    await rt.sessions.flush({ session_id })

    const events = loadLog(join(home, (await rt.sessions.meta({ session_id })).header.log_path)).events
    events.forEach((event, index) => expect(event.seq).toBe(index))
    expect(events.filter((e) => e.type === 'turn/start')).toHaveLength(2)
  })

  it('两个会话互不干扰', async () => {
    const rt = await makeRuntime([textScript, textScript])
    const a = await runTurn(rt, 'A 的话')
    const b = await runTurn(rt, 'B 的话')

    const readOf = async (id: string): Promise<string> =>
      readFileSync(join(home, (await rt.sessions.meta({ session_id: id })).header.log_path), 'utf8')
    expect(await readOf(a)).toContain('A 的话')
    expect(await readOf(a)).not.toContain('B 的话')
    expect(await readOf(b)).toContain('B 的话')
  })
})
