import type {} from '@lcode/agent'
import type {} from '@lcode/agent-loop'
import type {} from '@lcode/context-budget'
import type {} from '@lcode/system-prompt'
import type { CompactionResult } from '@lcode/compaction'
import type { Context } from '@lcode/context'
import type { SessionService } from '@lcode/session'
import { ERROR_CODES, asAgentId, isLcodeError } from '@lcode/util'
import type { Disposer } from '@lcode/util'
import {
  chooseCompactionRange,
  createModelCompactionSummarizer,
  type CompactionRangeOptions,
  normalizeSummaryResult,
  type CompactionSummarizer,
} from './compaction-summarizer.ts'
import { applySpillToSurface } from '@lcode/spill-local'
import { shouldCompact } from './compaction-threshold.ts'

/**
 * 触发阈值由 `compactionThreshold()` 计算，不再用固定比例。
 *
 * 旧实现是「窗口 90%」——没给输出预留留空间，89% 时若本次要输出 8K 就可能直接溢出。
 * 新公式取 `min(W × 0.85, W − O − B)`，详见 compaction-threshold.ts。
 * 这个常量只为兼容旧引用保留。
 */
export const AUTO_COMPACTION_RATIO = 0.85

export interface ContextRecoveryOptions {
  readonly ctx: Context
  readonly sessionOf: (sessionId: string) => SessionService
  readonly contextWindowOf: () => number | undefined
  /** 宿主注入的摘要器（测试/离线用）；缺省走默认模型 */
  readonly summarize?: CompactionSummarizer | undefined
}

/**
 * 两条恢复链都只挂在**步边界**或**请求失败点**（09 §5.1），不在流式或工具执行中途动手：
 * - `agent/pre-step`：用量 ≥ 90% 时压一次，每轮最多一次，避免同一轮反复付费；
 * - `agent/request-error`：只认 `EL-CONTEXT_OVERFLOW`，压缩真的推进了表面才让引擎重试。
 *
 * 自动压缩失败不阻断请求：摘要请求本身也可能超窗/断网，此时保留原历史，
 * 交给溢出恢复或把原始错误交给用户。
 */
export function registerContextRecovery(input: ContextRecoveryOptions): Disposer {
  const attemptedTurn = new Map<string, number>()

  const attempt = async (
    sessionId: string,
    session: SessionService,
    range: CompactionRangeOptions,
    trigger: 'threshold' | 'overflow',
  ): Promise<CompactionResult | undefined> => {
    const plan = chooseCompactionRange(session, range)
    if (plan === undefined) return undefined
    /*
     * prune / spill 在这里**按需**运行（docs/09 §3.2.5）。
     *
     * 它们不再监听 `agent/tool-result-appended` 主动触发：每结果替换会改写
     * 下一步请求的历史，让提供方前缀缓存从那个位置起失效（实测单轮浪费
     * 800K tokens）。压缩本来就是"接受一次缓存失效，换取更小的上下文"，
     * 把这两层合并进同一个时点，失效只发生一次。
     *
     * 失败不阻断：外置是优化，磁盘坏了就保留原文。
     */
    try {
      const prune = input.ctx.get('compactionPrune')
      for (const item of session.events()) {
        if (item.type !== 'tool/result') continue
        const callId = item.data.message?.toolCallId
        if (typeof callId !== 'string' || callId === '') continue
        // callId 形如 `read-1` / `call_xxx`：取前缀作为工具名，与原监听器行为一致
        const toolName = callId.split('-')[0] ?? ''
        prune.prune({ session, sourceEventSeq: item.seq, toolName })
      }
      // spill：把剩余的超长工具结果外置（applySpillToSurface 异步写盘）
      const spill = input.ctx.get('spill')
      applySpillToSurface({ sessionId, session, spill })
    } catch {
      // 服务不可用或磁盘失败：保留原文，压缩流程继续
    }
    const summarize = input.summarize ?? createModelCompactionSummarizer({
      ctx: input.ctx,
      ...(range.keepRecentTurns === undefined
        ? { keepRecentChars: range.keepRecentChars }
        : { keepRecentTurns: range.keepRecentTurns }),
    })
    const summarized = normalizeSummaryResult(await summarize({
      sessionId,
      session,
      ...(range.keepRecentTurns === undefined ? {} : { keepRecentTurns: range.keepRecentTurns }),
    }))
    if (summarized.summary.trim() === '') return undefined
    return input.ctx.get('compaction').compact({
      session,
      summary: summarized.summary,
      ...(summarized.usage === undefined ? {} : { usage: summarized.usage }),
      ...(summarized.provider === undefined ? {} : { provider: summarized.provider }),
      ...(summarized.model === undefined ? {} : { model: summarized.model }),
      start: plan.start,
      end: plan.end,
      trigger,
    })
  }

  const unregisterStep = input.ctx.on('agent/pre-step', async ({ agentId, turn }) => {
    const window = input.contextWindowOf()
    if (window === undefined || window <= 0) return
    /*
     * 服务可能已经注销：装配层收尾时会先停循环、再拆服务，而在途回合的
     * `agent/pre-step` 仍可能在这之后跑到一次。此时 `ctx.get` 直接抛
     * "service not found"，会把一个本来正常的收尾回合记成执行失败。
     *
     * 压缩是**优化**而不是正确性的一部分：拿不到服务就跳过这一步，零损失。
     */
    let agents: ReturnType<typeof input.ctx.get<'agents'>>
    try {
      agents = input.ctx.get('agents')
    } catch {
      return
    }
    const agent = agents.get(asAgentId(agentId))
    if (agent === undefined) return
    if (attemptedTurn.get(agent.sessionId) === turn) return

    const session = input.sessionOf(agent.sessionId)
    const assembled = await input.ctx.get('systemPrompt').assemble({ sessionId: agent.sessionId })
    const measurement = input.ctx.get('contextBudget').measure({
      session,
      system: assembled.system,
      tools: assembled.tools,
    })
    const used = measurement.providerTotal ?? measurement.total
    /*
     * 用统一的阈值函数判定：它同时考虑「窗口比例」与「输出预留 + 安全余量」，
     * 避免用量刚好低于 90% 却因为本次输出较大而溢出。
     */
    if (!shouldCompact(used, window)) return

    attemptedTurn.set(agent.sessionId, turn)
    try {
      await attempt(agent.sessionId, session, {
        // 保留最近内容的预算随窗口缩放：小窗口也要留得下"最近几轮"，大窗口不必留 30 万字符
        keepRecentChars: Math.min(12_000, Math.max(2_000, Math.floor(window * 0.3))),
      }, 'threshold')
    } catch {
      // 自动压缩失败不阻断本次请求；硬溢出还有 request-error 恢复链
    }
  })

  const recover = async (
    payload: { readonly sessionId: string; readonly session: SessionService; readonly error: unknown },
    next: () => Promise<{ readonly retry: boolean }>,
  ): Promise<{ readonly retry: boolean }> => {
    if (!isContextOverflow(payload.error)) return next()
    try {
      // 溢出恢复更激进：只留最近一轮，尽量把请求压进窗口
      const result = await attempt(payload.sessionId, payload.session, { keepRecentTurns: 1 }, 'overflow')
      if (result?.status === 'compacted') return { retry: true }
    } catch {
      // 恢复失败保留原始错误（引擎会把它抛给调用方）
    }
    return next()
  }
  const unregisterError = input.ctx.on('agent/request-error', recover as never)

  return () => {
    unregisterStep()
    unregisterError()
    attemptedTurn.clear()
  }
}

function isContextOverflow(error: unknown): boolean {
  return isLcodeError(error) && error.code === ERROR_CODES.EL_CONTEXT_OVERFLOW
}
