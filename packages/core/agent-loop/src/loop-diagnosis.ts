import type { SessionEvent } from '@lcode/session'

/**
 * **Agent 打转 / 停滞的检测**。
 *
 * ## 为什么不用步数上限
 *
 * 最直觉的兜底是"单轮超过 N 步就终止"。但它会**误杀正常的长程任务**——
 * 一个大重构天然需要几十上百步，步数多不等于卡住。
 *
 * DSH 的 agent loop 文档也明确不设内置轮次预算：它只留 `agent/turn-stopping`
 * 这类扩展点，把"要不要终止"交给策略层判断。这是对的方向。
 *
 * ## 真正的"卡住"信号是「停滞」
 *
 * 正常推进时每一步都在改变参数：读不同文件、改不同代码、跑不同命令。
 * 真正卡住时，**参数不再变化**，或者**结果不再变化**。所以判据从"做了多少步"
 * 换成"有没有产出新信息"：
 *
 * | 形态 | 判据 | 为什么可信 |
 * |---|---|---|
 * | `repeated-call` | 相邻调用的工具名 + 参数完全相同 | 模型在原地打转，正常推进不会重复同样的输入 |
 * | `stale-result` | 连续多个调用返回**完全相同的内容** | 反复查同一个东西、拿同样的答案 |
 * | `consecutive-failures` | 连续多个工具结果都是错误 | 工具坏了 / 参数一直错但模型不改 |
 *
 * ## 三档严重度：先提醒、再收敛、最后才终止
 *
 * 直接终止代价太大（误判打断正常任务），所以按重复次数分级：
 *
 * ```
 * 3 次  → notice   只写日志（观察）
 * 6 次  → steer    往会话里注入一条提醒，让模型自己换策略
 * 10 次 → halt     终止当前轮并报告原因
 * ```
 *
 * 中间这档是关键：**模型看到提醒往往会自己调整**，比直接终止便宜得多，
 * 也不会误杀——它只是多给一次机会，不是砍掉任务。
 */

/** 相邻相同调用达到这个次数 → 只记录。 */
export const REPEAT_NOTICE = 3
/** 达到这个次数 → 注入提醒，让模型换策略。 */
export const REPEAT_STEER = 6
/** 达到这个次数 → 终止当前轮。 */
export const REPEAT_HALT = 10
/** 连续相同结果达到这个次数 → 视为停滞（按 notice 处理）。 */
export const STALE_RESULT_NOTICE = 4
/** 连续相同结果达到这个次数 → 注入提醒。 */
export const STALE_RESULT_STEER = 8
/** 连续失败达到这个次数 → 注入提醒。 */
export const FAILURE_STEER = 3
/** 连续失败达到这个次数 → 终止当前轮。 */
export const FAILURE_HALT = 8

/**
 * 严重度：
 * - `notice` —— 只写日志，不打扰执行
 * - `steer`  —— 注入一条提醒消息，给模型一次自纠的机会
 * - `halt`   —— 终止当前轮
 */
export type LoopSeverity = 'notice' | 'steer' | 'halt'

export interface LoopDiagnosis {
  readonly kind: 'repeated-call' | 'stale-result' | 'consecutive-failures'
  readonly turn: number
  /** 人类可读的结论（直接写日志 / 注入提醒文本） */
  readonly detail: string
  /** 达到的严重度 */
  readonly severity: LoopSeverity
  /** 重复 / 失败发生的次数（用于日志与提醒文案） */
  readonly count: number
  /** 相关工具名 */
  readonly tool?: string | undefined
}

/**
 * 从事件流里诊察当前轮次是否有停滞迹象。
 *
 * 只看**最后一个 turn**：历史轮次的异常早已结束，没必要反复报。
 */
export function diagnoseLoop(events: readonly SessionEvent[]): LoopDiagnosis | undefined {
  const lastTurn = lastTurnOf(events)
  if (lastTurn === undefined) return undefined

  const turnEvents = events.filter((event) => (event.data as { readonly turn?: unknown }).turn === lastTurn)

  /* ── 形态 1：相邻调用完全相同 ── */
  const calls: { name: string; args: string }[] = []
  for (const event of turnEvents) {
    if (event.type !== 'tool/call') continue
    const data = event.data as { readonly name?: unknown; readonly arguments?: unknown }
    if (typeof data.name !== 'string') continue
    calls.push({ name: data.name, args: safeStringify(data.arguments) })
  }
  const tailRepeat = countTailRepeat(calls)
  if (tailRepeat.count >= REPEAT_NOTICE) {
    const severity: LoopSeverity =
      tailRepeat.count >= REPEAT_HALT ? 'halt' : tailRepeat.count >= REPEAT_STEER ? 'steer' : 'notice'
    return {
      kind: 'repeated-call',
      turn: lastTurn,
      severity,
      count: tailRepeat.count,
      detail: `同一调用连续重复 ${tailRepeat.count} 次：${tailRepeat.name ?? '?'}`,
      ...(tailRepeat.name === undefined ? {} : { tool: tailRepeat.name }),
    }
  }

  /* ── 形态 2：连续相同结果（查了但没新信息） ── */
  const results: { text: string }[] = []
  for (const event of turnEvents) {
    if (event.type !== 'tool/result') continue
    results.push({ text: resultTextOf(event) })
  }
  const stale = countTailIdentical(results.map((item) => item.text))
  if (stale >= STALE_RESULT_NOTICE) {
    const severity: LoopSeverity = stale >= STALE_RESULT_STEER ? 'steer' : 'notice'
    return {
      kind: 'stale-result',
      turn: lastTurn,
      severity,
      count: stale,
      detail: `连续 ${stale} 次工具返回相同内容（无新信息）`,
    }
  }

  /* ── 形态 3：连续失败 ── */
  let failures = 0
  for (let index = turnEvents.length - 1; index >= 0; index -= 1) {
    const event = turnEvents[index]
    if (event === undefined || event.type !== 'tool/result') continue
    const message = (event.data as { readonly message?: { readonly isError?: unknown } }).message
    if (message?.isError !== true) break
    failures += 1
  }
  if (failures >= FAILURE_STEER) {
    const severity: LoopSeverity = failures >= FAILURE_HALT ? 'halt' : 'steer'
    return {
      kind: 'consecutive-failures',
      turn: lastTurn,
      severity,
      count: failures,
      detail: `连续 ${failures} 个工具调用失败`,
    }
  }

  return undefined
}

/** 找最后一个 turn 编号。 */
function lastTurnOf(events: readonly SessionEvent[]): number | undefined {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event?.type !== 'turn/start') continue
    const turn = (event.data as { readonly turn?: unknown }).turn
    if (typeof turn === 'number') return turn
  }
  return undefined
}

/** 数一数末尾连续多少个相同的调用。 */
function countTailRepeat(calls: readonly { name: string; args: string }[]): {
  readonly count: number
  readonly name?: string | undefined
} {
  if (calls.length === 0) return { count: 0 }
  const last = calls[calls.length - 1]
  if (last === undefined) return { count: 0 }
  let count = 1
  for (let index = calls.length - 2; index >= 0; index -= 1) {
    const item = calls[index]
    if (item === undefined || item.name !== last.name || item.args !== last.args) break
    count += 1
  }
  return { count, name: last.name }
}

/** 数一数末尾连续多少个相同的字符串。 */
function countTailIdentical(values: readonly string[]): number {
  if (values.length === 0) return 0
  const last = values[values.length - 1]
  let count = 1
  for (let index = values.length - 2; index >= 0; index -= 1) {
    if (values[index] !== last) break
    count += 1
  }
  return count
}

/** 取工具结果的文本内容（用于判断"有没有新信息"）。 */
function resultTextOf(event: SessionEvent): string {
  const content = (event.data as { readonly message?: { readonly content?: unknown } }).message?.content
  if (typeof content === 'string') return content
  return safeStringify(content)
}

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value ?? null)
  } catch {
    return String(value)
  }
}
