import type { Context } from '@lcode/context'
import type { ModelSelection } from '@lcode/agent-default-model'
import type { AssistantMessage, ModelMessage, SessionService, TokenUsage } from '@lcode/session'
import { deriveRequestItems, deriveTurnMarkers, deriveVisibleSurfaceItems, isUserPrompt, type VisibleSurfaceItem } from '@lcode/session'
import { buildRequestBody } from '@lcode/agent-loop'

export interface CompactionSummaryInput {
  readonly sessionId: string
  readonly session: SessionService
  /** 只保留最近 N 轮；省略则按字符预算保留 */
  readonly keepRecentTurns?: number | undefined
}

/**
 * 摘要器的产出。
 *
 * 除了摘要文本，还带**摘要请求本身的真实用量**——有了它才能回答
 * 「这次压缩花了多少 token、命中多少缓存」，字符数估不出来。
 * 提供方不回传 usage 时 `usage` 省略，调用方照常压缩。
 */
export interface CompactionSummaryResult {
  readonly summary: string
  readonly usage?: TokenUsage | undefined
  readonly provider?: string | undefined
  readonly model?: string | undefined
}

/**
 * 手动压缩时由宿主提供的摘要器；不参与任何自动触发。
 *
 * 允许直接返回字符串（只关心摘要文本的场景，如测试或外部注入的简单摘要器），
 * 也允许返回结构化结果（带 usage / provider / model）。内部统一用
 * `normalizeSummaryResult` 归一化，调用方不需要分支处理。
 */
export type CompactionSummarizer = (
  input: CompactionSummaryInput,
) => Promise<string | CompactionSummaryResult> | string | CompactionSummaryResult

/**
 * 把摘要器产出归一化成结构化结果。
 *
 * 返回字符串时视为「只有摘要、没有 usage」——压缩照常进行，只是统计里少一项。
 */
export function normalizeSummaryResult(value: string | CompactionSummaryResult): CompactionSummaryResult {
  return typeof value === 'string' ? { summary: value } : value
}

/**
 * 模型摘要器：把"较早的历史前缀"压成一段给下一个请求继续用的摘要。
 *
 * 只有用户点「压缩上下文」时才会执行；不做步前检测，也不在请求失败后自动重试。
 */

export interface CompactionRangePlan {
  /** 永远从可见表面的 0 开始：只压前缀，保留最近上下文 */
  readonly start: 0
  /** 前缀右端点（[0, end) 被替换成摘要）；`items[end]` 一定是一条用户提问 */
  readonly end: number
  readonly prefixChars: number
  readonly keptItems: number
  /** 压缩区间内的消息数（= end） */
  readonly compactedItems: number
  /** 当前可见表面总消息数 */
  readonly totalItems: number
  /** 保留的完整用户轮次 */
  readonly keptTurns: number
  /** 总用户轮次（含被固定的） */
  readonly totalTurns: number
  /** 因用户固定而不可进入压缩区间的轮次 */
  readonly pinnedTurns: number
}

export interface CompactionRangeOptions {
  /** 至少给最近上下文留多少字符（默认 12k；与 keepRecentTurns 二选一） */
  readonly keepRecentChars?: number | undefined
  /** 至少保留最近 N 个用户轮次；优先于字符预算 */
  readonly keepRecentTurns?: number | undefined
  /** 至少要压掉多少字符，避免"压了但没省"（默认 1500） */
  readonly minimumSavingsChars?: number | undefined
}

const DEFAULT_KEEP_RECENT_CHARS = 12_000
const MIN_PREFIX_CHARS = 1_500
/** 摘要请求本身的输入上限：超出就丢掉前缀最老的部分（保留最近） */
const MAX_TRANSCRIPT_CHARS = 60_000
const MAX_ITEM_CHARS = 2_000
const SUMMARY_MAX_TOKENS = 2_000
const SUMMARY_TIMEOUT_MS = 90_000

/**
 * 选一个**安全前缀**：只切在一条真正的用户提问之前。
 *
 * 为什么不按 token 精确切：切点必须落在轮边界，落在工具调用中间会让日志派生出一个
 * 没有配对的 tool result（`compaction-summary` 会 fail-closed，但那时已经付过摘要成本）。
 * 一条用户提问之前天然是工具事务的闭合点，这也是 09 §6.2 的边界选择算法在单会话里的落地。
 */
export function chooseCompactionRange(
  session: SessionService,
  options: CompactionRangeOptions = {},
): CompactionRangePlan | undefined {
  const items = deriveVisibleSurfaceItems(session.events())
  if (items.length < 2) return undefined

  const chars = items.map((item) => messageChars(item.message))
  const prefix = new Array<number>(items.length + 1).fill(0)
  for (let index = 0; index < items.length; index += 1) {
    prefix[index + 1] = (prefix[index] ?? 0) + (chars[index] ?? 0)
  }
  const total = prefix[items.length] ?? 0

  const keepRecentChars = Math.max(0, options.keepRecentChars ?? DEFAULT_KEEP_RECENT_CHARS)
  const minimumSavings = Math.max(MIN_PREFIX_CHARS, options.minimumSavingsChars ?? 0)
  const markers = deriveTurnMarkers(session.events())

  // 候选切点：用户提问（不含工具结果消息），且不能是第一条——前面没有东西可压
  const boundaries: number[] = []
  const allPrompts: number[] = []
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index]
    if (item === undefined || !isUserPrompt(item.message)) continue
    allPrompts.push(index)
    if (index > 0) boundaries.push(index)
  }
  // 固定轮次从**所有**提问算起：第一条被固定时，前面没有任何可压区间
  const pinned = allPrompts.filter((index) => {
    const item = items[index]
    return item !== undefined && markers.get(item.sourceSeq)?.pinned === true
  })
  const pinnedTurns = pinned.length
  // 固定轮次绝不能被吞进摘要：压缩右端点必须落在最早的固定轮之前
  const firstPinned = pinned[0]
  const pinnedLimit = firstPinned ?? items.length
  // end === pinnedLimit 是合法的：区间 [0,end) 正好在该轮开始前结束
  const viable = boundaries.filter((end) => end <= pinnedLimit && (prefix[end] ?? 0) >= minimumSavings && end < items.length)
  if (viable.length === 0) return undefined

  const turnCountAfter = (end: number): number => boundaries.filter((boundary) => boundary >= end).length
  const keepRecentTurns = options.keepRecentTurns
  let end: number | undefined
  if (keepRecentTurns !== undefined) {
    // 从后往前挑：留下至少 N 轮的前提下尽可能多压
    for (let index = viable.length - 1; index >= 0; index -= 1) {
      const candidate = viable[index]
      if (candidate !== undefined && turnCountAfter(candidate) >= Math.max(1, keepRecentTurns)) {
        end = candidate
        break
      }
    }
    end ??= viable[0]
  } else {
    /*
     * 从后往前挑：尽可能多压，但最近上下文至少留 keepRecentChars。
     * 一个都满足不了时退回**最早**的切点——宁可少压一点，也不能把最近几轮抹掉。
     */
    for (let index = viable.length - 1; index >= 0; index -= 1) {
      const candidate = viable[index]
      if (candidate === undefined) continue
      if (total - (prefix[candidate] ?? 0) >= keepRecentChars) {
        end = candidate
        break
      }
    }
    end ??= viable[0]
  }
  if (end === undefined) return undefined
  return {
    start: 0,
    end,
    prefixChars: prefix[end] ?? 0,
    keptItems: items.length - end,
    compactedItems: end,
    totalItems: items.length,
    keptTurns: turnCountAfter(end),
    totalTurns: allPrompts.length,
    pinnedTurns,
  }
}

export interface ModelCompactionSummarizerOptions {
  readonly ctx: Context
  readonly keepRecentChars?: number | undefined
  /** 注入点（测试用）；默认走 `ctx.get('llm')` + 默认模型 */
  readonly signal?: AbortSignal | undefined
}

export function createModelCompactionSummarizer(options: ModelCompactionSummarizerOptions): CompactionSummarizer {
  return async ({ sessionId, session, keepRecentTurns }) => {
    const selection = options.ctx.get('agentDefaultModel').get()
    if (selection === undefined) throw new Error('没有默认模型，无法执行上下文摘要')

    const adapter = options.ctx.get('llm').get(selection.provider)
    if (adapter === undefined) throw new Error(`没有注册模型适配器：${selection.provider}`)

    const plan = chooseCompactionRange(session, {
      ...(keepRecentTurns === undefined
        ? { keepRecentChars: options.keepRecentChars }
        : { keepRecentTurns }),
    })
    if (plan === undefined) throw new Error('没有可压缩的安全范围')

    // 屏蔽轮次既然不进入模型请求，也不该被摘要成"之前讨论过"的内容
    const allowed = new Set(deriveRequestItems(session.events()).map((item) => item.sourceSeq))
    const items = deriveVisibleSurfaceItems(session.events())
      .slice(0, plan.end)
      .filter((item) => allowed.has(item.sourceSeq))
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), SUMMARY_TIMEOUT_MS)
    options.signal?.addEventListener('abort', () => controller.abort(), { once: true })
    try {
      const prepared = await adapter.prepareCall(withSummaryParams(selection), { signal: controller.signal })
      /*
       * **回放原会话前缀，只为命中提供方缓存**（docs/09 §3.2.5）。
       *
       * 摘要请求把 system / tools / 历史消息按原样重新发一遍，只在末尾追加一条
       * 压缩指令。这样它与会话的上一个请求共享同一个前缀，提供方的热前缀缓存
       * 可以直接复用——实测（deepseek-flash）命中 92~93%。
       *
       * 反过来，任何一处「看起来等价」的改动都会让缓存归零（实测均为 0%）：
       * - 换成摘要专用的 system prompt；
       * - 传空工具列表（工具声明是请求头的一部分）；
       * - 把历史重新渲染成一段 transcript 文本（不再是原始消息结构）。
       *
       * 所以这里刻意**不做**任何格式转换：直接取 `assemble()` 的 system 与 tools，
       * 消息用 `item.message` 原对象。压缩指令放在末尾独立一条 user 消息里，
       * 与引擎追加 volatile 段的做法一致。
       */
      /*
       * **必须有 systemPrompt 服务**：它提供回放用的 system 与 tools。
       *
       * 生产装配里这是硬依赖——`runtime-profile.ts` 声明了 `provides: ['systemPrompt']`，
       * 其它条目通过 `requires` 依赖它，缺了会在 `composeRuntimeProfile` 阶段就以
       * `EC_COMPOSITION_MISSING` 失败。所以「装配成功但拿不到它」这种情况不存在，
       * 真拿不到就说明装配坏了，应该直接暴露而不是静默降级。
       *
       * （早先这里有一条「回退到重新渲染 transcript」的分支，会把长消息截断到
       * 2000 字符，摘要质量明显下降且用户无感。已删除。）
       */
      const assembled = await options.ctx.get('systemPrompt').assemble({ sessionId })
      const call = {
        ...prepared,
        request: {
          ...prepared.request,
          body: buildRequestBody(
            assembled.system,
            [
              ...items.map((item) => item.message),
              { role: 'user', content: [{ type: 'text', text: SUMMARY_SYSTEM_PROMPT }] },
            ],
            assembled.tools,
          ),
        },
      }
      let streamed = ''
      let finalText = ''
      /* 摘要请求的真实用量：提供方在流末尾回传，用于记录成本与缓存命中 */
      let usage: TokenUsage | undefined
      for await (const chunk of adapter.stream(call, controller.signal)) {
        if (chunk.type === 'text-delta') streamed += chunk.text
        if (chunk.type === 'usage') usage = chunk.usage
        if (chunk.type === 'done') finalText = assistantText(chunk.message)
      }
      const summary = (finalText === '' ? streamed : finalText).trim()
      if (summary === '') throw new Error('摘要模型返回了空内容')
      return {
        summary,
        ...(usage === undefined ? {} : { usage }),
        provider: selection.provider,
        model: selection.model,
      }
    } finally {
      clearTimeout(timer)
    }
  }
}

/** 摘要请求只是文本生成：不暴露工具、压低温度、限制输出长度 */
function withSummaryParams(selection: ModelSelection): ModelSelection {
  return {
    provider: selection.provider,
    model: selection.model,
    params: {
      ...(selection.params ?? {}),
      temperature: 0.2,
      maxTokens: SUMMARY_MAX_TOKENS,
    },
  }
}

/** 模型可见消息 → 摘要输入；工具调用/结果也保留形状，否则摘要会丢失"做过什么" */
export function renderTranscript(items: readonly VisibleSurfaceItem[]): string {
  const pieces: string[] = []
  for (const item of items) {
    const message = item.message
    const label = isToolResult(message)
      ? 'tool-result'
      : message.role === 'assistant'
        ? 'assistant'
        : 'user'
    pieces.push(`### ${label}\n${messageText(message).slice(0, MAX_ITEM_CHARS)}`)
  }
  const joined = pieces.join('\n\n')
  if (joined.length <= MAX_TRANSCRIPT_CHARS) return joined
  // 前缀太长时保留最近的一大段：越靠近当前，越决定下一步怎么做
  const head = Math.floor(MAX_TRANSCRIPT_CHARS * 0.2)
  const tail = MAX_TRANSCRIPT_CHARS - head
  return `${joined.slice(0, head)}\n\n... [older transcript omitted] ...\n\n${joined.slice(-tail)}`
}

/*
 * 压缩指令。
 *
 * ## 为什么是「固定结构 + 自由判断」
 *
 * Anthropic 的实测结论是「告诉模型记忆是用来干嘛的，别教它必须怎么用」——
 * 把「只记失败经验」这类内容约束强加给强模型反而会掉分。但完全没有结构时，
 * 摘要又容易漏掉技术细节。
 *
 * 折中：**规定输出结构（分哪几节），不规定内容取舍（哪些值得留）**。
 * 结构只是格式，模型按节填写；某条信息重不重要留给它判断。
 * 这与 DSH 的做法一致（它用八节模板 + 强约束保留标识符）。
 *
 * 两条硬规则不是微操，而是安全底线：
 * - 不编造（记错比漏记更致命，会把后续会话全带进沟里）；
 * - 已有检查点要合并而非叠加（否则多轮压缩后摘要逐层稀释）。
 */
const SUMMARY_SYSTEM_PROMPT = [
  'You are a compaction engine for this AI coding assistant. Condense the conversation above into a structured checkpoint that lets another model resume the work with no loss of essential context.',
  '',
  'Use terse bullets. Keep the sections below in order; write "(none)" for an empty section — never drop a section.',
  '',
  '## 用户目标与约束',
  '## 技术概念与约定',
  '## 涉及的文件与代码',
  '## 错误与修复',
  '## 未完成的工作',
  '## 当前进展',
  '## 下一步',
  '## 关键上下文',
  '',
  'Rules:',
  '- Preserve exact file paths, commands, error strings, identifiers, numeric values, function signatures and syntax fragments.',
  '- 用与对话一致的语言书写（对话是中文就用中文）。',
  '- Capture user feedback and explicit instructions faithfully, especially corrections.',
  '- Do NOT invent anything that did not happen. If a detail is uncertain, mark it as 未确认 rather than guessing.',
  '- If the conversation already contains a <compacted-summary> block, it is a PRIOR checkpoint. Do not copy it forward verbatim: preserve still-true facts, drop stale ones, and merge newer information into a single consolidated summary under the same structure.',
  '- Do NOT mention this summarization request or that the context was compacted.',
  '- Output only the checkpoint text: do not call any tool or take any other action.',
].join('\n')

function messageChars(message: ModelMessage): number {
  return messageText(message).length
}

function messageText(message: ModelMessage): string {
  if (typeof message.content === 'string') return message.content
  const parts: string[] = []
  for (const block of message.content) {
    if (block.type === 'text') parts.push(block.text)
    else if (block.type === 'image' || block.type === 'image-ref') parts.push('[image]')
    else if (block.type === 'file-ref') parts.push(`[attachment: ${block.path}]\n${block.content}`)
    else if (block.type === 'skill') parts.push(`[skill: ${block.name}]`)
    else if (block.type === 'tool_use') parts.push(`[tool call ${block.name}] ${safeJson(block.input)}`)
    else if (block.type === 'tool_result') parts.push(`[tool result] ${typeof block.content === 'string' ? block.content : safeJson(block.content)}`)
  }
  return parts.join('\n')
}

function assistantText(message: AssistantMessage): string {
  return message.content
    .map((block) => (block.type === 'text' ? block.text : ''))
    .join('')
}

function isToolResult(message: ModelMessage): message is Extract<ModelMessage, { readonly toolCallId: string }> {
  return message.role === 'user' && typeof (message as { readonly toolCallId?: unknown }).toolCallId === 'string'
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}
