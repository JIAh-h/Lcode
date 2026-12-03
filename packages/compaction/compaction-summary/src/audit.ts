/**
 * 压缩摘要的标识符校验。
 *
 * ## 为什么需要
 *
 * Anthropic 的记忆研究里最扎心的一条：**记错比漏记更致命**。漏记顶多下次重查，
 * 记错则会让后续所有会话照着错误结论走，而且无从发现——新会话看不到当初是怎么
 * 推出来的，只看到摘要里白纸黑字写着「已验证」。
 *
 * 摘要由模型生成，prompt 里虽然要求「不编造、不确定就标为未确认」，但那是软约束。
 * 这里做一层机械校验：把原文里**可机械识别**的关键标识符抽出来，看摘要覆盖了多少。
 *
 * ## 只校验「可机械识别」的部分
 *
 * 不做语义判断（那需要另一次模型调用，成本与收益都不划算），只查四类在技术对话里
 * 最容易「写错一个字符就完全失效」的字面量：
 *
 * | 类型 | 例子 | 写错的后果 |
 * |---|---|---|
 * | 文件路径 | `packages/fs/tool-fs/src/tools.ts` | 改代码时找不到文件 |
 * | 错误码/常量 | `EL-CONTEXT_OVERFLOW`、`MAX_ITEM_CHARS` | 搜索不到、误以为是新问题 |
 * | URL/协议 | `lcode://spill/<uuid>` | 取不回外置内容 |
 * | 数字 + 单位 | `12_000`、`90%` | 阈值理解错一个量级 |
 *
 * ## 校验失败怎么办
 *
 * **不阻断压缩**——摘要仍然可用，只是可能漏了细节。把缺失项以一条附录的形式
 * 附在摘要末尾，成本约几十个字符，让模型仍能看到这些字面量。
 *
 * 这样做的取舍：宁可多带一条附录，也不要静默丢掉一个文件路径。
 */

/** 一次校验的结果。 */
export interface SummaryAudit {
  /** 原文中出现、摘要中也出现的关键标识符 */
  readonly covered: readonly string[]
  /** 原文中出现、摘要里缺失的关键标识符（已按重要性排序、去重、限量） */
  readonly missing: readonly string[]
}

/**
 * 从文本里抽取关键标识符。
 *
 * 只取「看起来是硬标识符」的片段，避免把普通词语当成必须保留项——否则摘要里
 * 出现几十条「missing」附录，反而盖过正文。
 */
export function extractIdentifiers(text: string): readonly string[] {
  const found = new Set<string>()

  /*
   * 文件路径：至少带一个 `/` 或 `\`，且末段有扩展名。
   * 例：`packages/fs/tool-fs/src/tools.ts`、`apps\desktop\main.ts`
   * 排除：`http://...`（下面单独处理）、纯 URL 片段。
   */
  for (const match of text.matchAll(/(?<![\w/:])(?:[\w.-]+[/\\]){2,}[\w.-]+\.[A-Za-z0-9]{1,6}\b/g)) {
    const value = match[0]
    if (value.startsWith('http')) continue
    found.add(value)
  }

  /*
   * 全大写标识符（错误码、环境变量、常量）。
   * 例：`EL-CONTEXT_OVERFLOW`、`EC_COMPOSITION_MISSING`、`MAX_ITEM_CHARS`
   * 要求至少两段用 `-` 或 `_` 连接，避免把 `OK`、`README` 这类通用词收进来。
   */
  for (const match of text.matchAll(/\b[A-Z][A-Z0-9]*(?:[-_][A-Z0-9]+)+\b/g)) {
    const value = match[0]
    // 常见缩写/噪音排除
    if (/^(?:UTF|ISO|HTTP|HTTPS|JSONL?|API|GUI|CLI|URL|URI|MIME)$/.test(value)) continue
    found.add(value)
  }

  /* 自定义协议 locator：`lcode://spill/<id>` 这类，取协议前缀即可 */
  for (const match of text.matchAll(/\b[a-z][a-z0-9+.-]*:\/\/[a-z0-9._/<>-]*/gi)) {
    const value = match[0]
    // 内部协议才是硬依赖；外部 URL 写错影响小
    if (value.startsWith('http')) continue
    found.add(value.replace(/<[^>]*>/g, ''))
  }

  /*
   * 带下划线的数字（易读写法）与百分比。
   * 例：`12_000`、`65_536`、`90%`
   * 普通的 `1`、`2` 不收——那些多半是序号，收进来只会制造噪音。
   */
  for (const match of text.matchAll(/\b\d{1,3}(?:_\d{3})+\b|\b\d+(?:\.\d+)?%/g)) {
    found.add(match[0])
  }

  return [...found]
}

/**
 * 校验摘要覆盖了原文里多少关键标识符。
 *
 * 比较是**子串匹配**（摘要里包含该标识符即算覆盖）：模型可能把路径写进代码块、
 * 或加反引号包裹，这些都算覆盖。
 *
 * @param original  被压缩区间的原文（拼接后）
 * @param summary   模型生成的摘要
 * @param limit     缺失项最多返回几条（太多会盖过摘要正文）
 */
export function auditSummary(original: string, summary: string, limit = 12): SummaryAudit {
  const ids = extractIdentifiers(original)
  const covered: string[] = []
  const missing: string[] = []
  for (const id of ids) {
    if (summary.includes(id)) covered.push(id)
    else missing.push(id)
  }
  /*
   * 缺失项按「越长越靠前」排序：长标识符通常是具体路径/常量，比短数字更重要。
   * 截断到 limit 条，避免附录比摘要本身还长。
   */
  missing.sort((a, b) => b.length - a.length)
  return { covered, missing: missing.slice(0, limit) }
}

/**
 * 把校验缺失项作为附录追加到摘要末尾。
 *
 * 附录刻意写得很短，且明确标注「原文另含」——避免模型误以为这些是新的结论，
 * 它们只是从被遮蔽的原文里保留下来的字面量。
 */
export function appendAuditAppendix(summary: string, missing: readonly string[]): string {
  if (missing.length === 0) return summary
  return `${summary}\n\n## 原文另含（机械提取，未经语义归纳）\n${missing.map((id) => `- \`${id}\``).join('\n')}`
}
