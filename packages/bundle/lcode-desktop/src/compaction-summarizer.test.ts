import { describe, expect, it } from 'vitest'
import { createContext } from '@lcode/context'
import { InMemoryAgentDefaultModelService } from '@lcode/agent-default-model'
import { InMemoryLlmRegistry } from '@lcode/llm'
import type { LlmAdapter } from '@lcode/llm'
import { InMemorySessionStore, deriveVisibleSurfaceItems } from '@lcode/session'
import { asSessionId } from '@lcode/util'
import { InMemorySystemPromptService } from '@lcode/system-prompt'
import { InMemoryToolRegistry } from '@lcode/tools'
import { chooseCompactionRange, createModelCompactionSummarizer, renderTranscript } from './compaction-summarizer.ts'

function sessionWithHistory(): InMemorySessionStore {
  const session = new InMemorySessionStore(asSessionId('summarizer'))
  session.append({ type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: `旧目标：${'改代码'.repeat(700)}` }] } })
  session.append({
    type: 'assistant/message',
    data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '已经改完 a.ts。' }] } },
  })
  session.append({ type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: '保留的新问题。' }] } })
  return session
}

/**
 * Registers the `systemPrompt` service that the summarizer needs.
 *
 * Production wiring declares it as a hard dependency (`provides: ['systemPrompt']`
 * in runtime-profile.ts), and the summarizer replays its `system` / `tools` to hit
 * the provider prefix cache. Tests do not build a full runtime, so we use the real
 * `InMemorySystemPromptService` with an empty tool registry as the stub - closer to
 * production behaviour than a hand-written fake.
 */
function registerSystemPrompt(ctx: ReturnType<typeof createContext>): void {
  const tools = new InMemoryToolRegistry(ctx)
  const systemPrompt = new InMemorySystemPromptService(tools)
  systemPrompt.section('base', 'You are the Lcode coding assistant.')
  ctx.set('systemPrompt', systemPrompt)
}
describe('model compaction summarizer', () => {
  it('只切在用户提问之前，并保留最近上下文', () => {
    const session = sessionWithHistory()
    const plan = chooseCompactionRange(session, { keepRecentChars: 1 })
    expect(plan).toMatchObject({ start: 0, end: 2, keptItems: 1 })
    expect(plan?.prefixChars).toBeGreaterThan(1_500)

    // 只有一条提问：前面没有可压的东西
    const single = new InMemorySessionStore(asSessionId('single'))
    single.append({ type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: 'x'.repeat(2_000) }] } })
    expect(chooseCompactionRange(single)).toBeUndefined()
  })

  it('按“保留最近 N 轮”选范围；固定轮次之前才可压', () => {
    const session = new InMemorySessionStore(asSessionId('turns'))
    for (let turn = 1; turn <= 4; turn += 1) {
      session.append({ type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: `第 ${turn} 问：${'细节'.repeat(1_200)}` }] } })
      session.append({ type: 'assistant/message', data: { turn, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: `第 ${turn} 答` }] } } })
    }
    const plan = chooseCompactionRange(session, { keepRecentTurns: 2 })
    expect(plan).toMatchObject({ keptTurns: 2, totalTurns: 4 })
    expect(plan!.keptItems).toBeGreaterThanOrEqual(2)

    const pinnedMiddle = new InMemorySessionStore(asSessionId('pinned-middle'))
    for (let turn = 1; turn <= 3; turn += 1) {
      const user = pinnedMiddle.append({ type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: `第 ${turn} 问：${'细节'.repeat(1_200)}` }] } })
      pinnedMiddle.append({ type: 'assistant/message', data: { turn, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: `第 ${turn} 答` }] } } })
      if (turn === 2) pinnedMiddle.append({ type: 'context/turn-marker', data: { targetSeq: user.seq, pinned: true } })
    }
    const guarded = chooseCompactionRange(pinnedMiddle, { keepRecentChars: 1 })
    expect(guarded?.pinnedTurns).toBe(1)
    // 切点最多落在第 2 问之前；固定轮本身不会被吞进摘要
    expect(guarded!.end).toBeLessThanOrEqual(2)

    pinnedMiddle.append({ type: 'context/turn-marker', data: { targetSeq: 0, pinned: true } })
    expect(chooseCompactionRange(pinnedMiddle, { keepRecentChars: 1 })).toBeUndefined()
  })

  it('摘要请求带 system 指令、不带工具，且只包含被压缩的前缀', async () => {
    const calls: { request: { body: unknown } }[] = []
    const adapter: LlmAdapter = {
      providerInfo: () => ({ id: 'fake', name: 'fake', capabilities: { streaming: true, reasoning: false, toolCalls: false } }),
      listModels: async () => [],
      resolveModel: async (selection) => ({ provider: 'fake', model: selection.model }),
      prepareCall: async (selection) => ({
        provider: 'fake',
        model: selection.model,
        ...(selection.params === undefined ? {} : { params: selection.params }),
        request: { endpoint: 'fake://', headers: {}, body: {} },
        retryPolicy: { maxAttempts: 1, baseDelayMs: 0, shouldRetry: () => false },
      }),
      stream: async function* (call) {
        calls.push(call as unknown as { request: { body: unknown } })
        yield { type: 'text-delta', text: '旧轮摘要。' }
        yield { type: 'done', message: { role: 'assistant', content: [{ type: 'text', text: '旧轮摘要。' }] } }
      },
      providerRetryPolicy: () => ({ maxAttempts: 1, baseDelayMs: 0, shouldRetry: () => false }),
    }

    const ctx = createContext()
    const llm = new InMemoryLlmRegistry()
    llm.register(adapter)
    ctx.set('llm', llm)
    const models = new InMemoryAgentDefaultModelService()
    await models.set({ provider: 'fake', model: 'small' })
    ctx.set('agentDefaultModel', models)
    registerSystemPrompt(ctx)

    const session = sessionWithHistory()
    const summarizer = createModelCompactionSummarizer({ ctx, keepRecentChars: 1 })
    const result = await summarizer({ sessionId: 'summarizer', session })
    expect(typeof result === 'string' ? result : result.summary).toBe('旧轮摘要。')

    expect(calls).toHaveLength(1)
    const call = calls[0]
    if (call === undefined) throw new Error('应当发出一次摘要请求')
    const body = call.request.body as { system: string; messages: readonly unknown[]; tools: readonly unknown[] }
    /*
     * 回放原会话前缀：system / tools 来自会话装配，而不是摘要专用 prompt。
     * 压缩指令放在**最后一条 user 消息**里——这样前缀与会话请求逐字一致，
     * 提供方的前缀缓存才能命中（实测 92~93%）。
     */
    expect(body.system).toBe('You are the Lcode coding assistant.')
    const last = body.messages[body.messages.length - 1] as { role: string; content: readonly { text?: string }[] }
    expect(last.role).toBe('user')
    expect(JSON.stringify(last)).toContain('compaction engine')
    // 历史消息按原顺序回放，保留最近一轮（不含被压缩的前缀）
    const transcript = JSON.stringify(body.messages.slice(0, -1))
    expect(transcript).toContain('a.ts')
  })

  it('transcript 保留工具调用的形状，并对超长单条截断', () => {
    const session = new InMemorySessionStore(asSessionId('tool-transcript'))
    session.append({ type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: '读文件' }] } })
    session.append({
      type: 'assistant/message',
      data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'tool_use', id: 'c1', name: 'read', input: { path: 'a.ts' } }] } },
    })
    session.append({
      type: 'tool/result',
      data: { turn: 1, step: 1, message: { role: 'user', toolCallId: 'c1', content: 'Y'.repeat(5_000), isError: false } },
    })
    session.append({ type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: '继续' }] } })
    const plan = chooseCompactionRange(session, { keepRecentChars: 1 })
    if (plan === undefined) throw new Error('应当选出可压缩范围')
    const items = deriveVisibleSurfaceItems(session.events()).slice(0, plan.end)
    const transcript = renderTranscript(items)
    expect(transcript).toContain('[tool call read]')
    expect(transcript).toContain('tool-result')
    // 单条超长结果被截到 2000 字符以内
    expect(transcript.length).toBeLessThan(4_500)
  })
})
