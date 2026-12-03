/**
 * 自动压缩的触发阈值。
 *
 * ## 为什么不能直接用「窗口的固定百分比」
 *
 * 原实现是 `used >= window * 0.9`。问题在于它**没有考虑输出预留**：一次请求除了
 * 输入历史，还要为模型输出留出空间。当 `used` 刚到 89% 时，如果这次请求需要输出
 * 8K token，`89% + 8K` 可能直接越过窗口上限 —— 于是请求溢出，白白多付一次失败的
 * 往返，再走恢复链重试。
 *
 * ## 公式
 *
 * ```
 * threshold = min(W × ratio, W − O − B)
 * ```
 *
 * | 符号 | 含义 | 取值 |
 * |---|---|---|
 * | `W` | 上下文窗口 | 由模型配置解析（`context_window_in` / `context_window_max`） |
 * | `ratio` | 常规比例上限 | 0.85 |
 * | `O` | 输出预留 | 本次请求的 `maxTokens`；未知时按窗口的 5% 估 |
 * | `B` | 安全余量 | `max(8_192, W × 0.05)` |
 *
 * 两项取 `min` 的意义：
 * - `W × ratio` 保证不会把窗口用满（给增长留缓冲）；
 * - `W − O − B` 保证**即使这次请求输出到上限**也不会溢出。
 *
 * ## 与 DSH 的差异
 *
 * DSH 用 `floor(min(W × 0.8, W − O − B))`，其中 `B = 65_536`。那个余量是为大窗口
 * 模型（几百 K 上下文）设计的保守值。直接照搬到 128K 窗口上会让阈值降到 60K 左右，
 * 压缩触发得过早——反而增加摘要调用次数与信息损失。
 *
 * 所以这里的 `B` 按窗口比例缩放（5%，下限 8K），小窗口不会被压得太狠，
 * 大窗口仍保留足够安全距离。
 */

/** 常规比例上限：不超过窗口的 85%。 */
export const CONTEXT_RATIO_LIMIT = 0.85

/** 安全余量的下限（token）。 */
const MIN_HEADROOM_TOKENS = 8_192

/** 窗口未知时，输出预留按窗口的 5% 估算。 */
const OUTPUT_RESERVE_RATIO = 0.05

/**
 * 计算自动压缩的触发阈值（token）。
 *
 * @param window          上下文窗口（token）；<= 0 或非有限值时返回 `undefined`
 * @param maxOutputTokens 本次请求的输出上限；未知时传 `undefined`，按窗口 5% 估
 */
export function compactionThreshold(
  window: number,
  maxOutputTokens?: number | undefined,
): number | undefined {
  if (!Number.isFinite(window) || window <= 0) return undefined

  const ratioLimit = Math.floor(window * CONTEXT_RATIO_LIMIT)
  const outputReserve = maxOutputTokens !== undefined && maxOutputTokens > 0
    ? maxOutputTokens
    : Math.floor(window * OUTPUT_RESERVE_RATIO)
  const headroom = Math.max(MIN_HEADROOM_TOKENS, Math.floor(window * 0.05))

  /*
   * `W − O − B` 在极小窗口（如 16K）下可能 <= 0：
   * 那说明这个配置本身放不下「输入 + 输出 + 余量」，压缩阈值只能退到 0——
   * 意味着每次步边界都会尝试压缩。这比让请求直接溢出好（至少能继续工作），
   * 但设置页应提示窗口配置过小。
   */
  const headroomLimit = window - outputReserve - headroom
  return Math.max(0, Math.min(ratioLimit, headroomLimit))
}

/**
 * 判断当前用量是否达到压缩阈值。
 *
 * 单独抽出来是为了让调用方与测试共用同一套比较逻辑（避免 `>=` 与 `>` 不一致）。
 */
export function shouldCompact(used: number, window: number, maxOutputTokens?: number | undefined): boolean {
  const threshold = compactionThreshold(window, maxOutputTokens)
  if (threshold === undefined) return false
  return used >= threshold
}
