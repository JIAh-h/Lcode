/**
 * 多轮压缩的检查点合并校验。
 *
 * ## 问题
 *
 * 会话可以反复压缩。第二次压缩时，被遮蔽的区间里可能已经包含**上一次的摘要**——
 * 也就是「摘要的摘要」。这在语义上有两个风险：
 *
 * 1. **逐层稀释**：每次压掉一部分细节，几轮之后早期事实只剩一个模糊轮廓；
 * 2. **叠加膨胀**：模型把旧摘要整段抄进新摘要，长度不降反升。
 *
 * DSH 的做法是在压缩指令里明确要求合并：
 *
 * > If the conversation already contains a `<compacted-summary>` block, it is a
 * > PRIOR checkpoint. Do not copy it forward verbatim: preserve still-true facts,
 * > drop stale ones, and merge newer information into a single consolidated summary.
 *
 * 这条已经写进 `SUMMARY_SYSTEM_PROMPT` 了，但那只是**提示词层面的软约束**。
 * 这个模块做一层机械校验：压缩前后比较检查点数量与内容，把异常情况暴露出来。
 *
 * ## 为什么只做「检测」不做「纠正」
 *
 * 自动纠正需要再调一次模型（用哪个 prompt？纠正到什么程度？），成本高且可能
 * 引入新的错误。更稳妥的是**记录事实**：在 `compaction/summary` 事件里标记
 * 本次是否合并了旧检查点，让回放与排障能看出来。
 */

/** 检查点包裹标签（与 compaction-summary 写入时一致）。 */
const CHECKPOINT_MARKER = '<compacted-summary>'

/**
 * 判断一段文本是否是压缩检查点。
 *
 * 同时认新格式（`<compacted-summary>` 标签）与旧格式（`[Conversation summary]`
 * 前缀）——老会话里的存量检查点仍然是旧格式。
 */
export function isCheckpointText(text: string): boolean {
  return text.startsWith('[Conversation summary]') || text.includes(CHECKPOINT_MARKER)
}

/**
 * 从一段消息文本里取出检查点的摘要正文。
 *
 * 返回 `undefined` 表示这段文本不是检查点。
 */
export function checkpointBody(text: string): string | undefined {
  const start = text.indexOf(CHECKPOINT_MARKER)
  if (start < 0) {
    if (!text.startsWith('[Conversation summary]')) return undefined
    return text.slice('[Conversation summary]'.length).trim()
  }
  const bodyStart = start + CHECKPOINT_MARKER.length
  const end = text.indexOf('</compacted-summary>', bodyStart)
  return text.slice(bodyStart, end < 0 ? undefined : end).trim()
}

/** 一次压缩里「合并了哪些旧检查点」的事实。 */
export interface MergeFacts {
  /** 被本次压缩吞掉的旧检查点数量（0 表示这是首次压缩） */
  readonly priorCheckpoints: number
  /** 旧检查点正文的总字符数 */
  readonly priorChars: number
  /**
   * 诊断信息：新摘要比旧检查点总和还短多少。
   *
   * 负数表示**新摘要比旧的更长**——那通常意味着模型在叠加而不是合并，
   * 值得在日志里留痕（不阻断压缩：有时旧摘要确实压得很粗，补充细节后变长是合理的）。
   */
  readonly shrinkChars: number
}

/**
 * 统计被压缩区间里包含多少个旧检查点。
 *
 * @param texts 被遮蔽区间的消息文本（已抽取的纯文本）
 */
export function collectMergeFacts(texts: readonly string[], newSummaryChars: number): MergeFacts {
  let count = 0
  let chars = 0
  for (const text of texts) {
    const body = checkpointBody(text)
    if (body === undefined) continue
    count += 1
    chars += body.length
  }
  return {
    priorCheckpoints: count,
    priorChars: chars,
    shrinkChars: chars - newSummaryChars,
  }
}
