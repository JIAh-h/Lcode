// 会话正文先取最近 4 轮；普通短对话可继续填充至 12 轮。
// 只计算剔除流式分片后的事件，不为满足预算截断单轮。回放仍沿用独立的 40 轮窗口。
const MIN_CHAT_TURNS = 4
const MAX_CHAT_TURNS = 12
const CHAT_EVENT_BUDGET = 360

export function sliceEventsByTurns<T extends { readonly type: string; readonly seq: number }>(
  events: readonly T[],
  opts: { readonly turnLimit: number; readonly beforeSeq?: number; readonly conversation?: boolean },
): { readonly events: readonly T[]; readonly hasMore: boolean } {
  const before = opts.beforeSeq
  const end = before === undefined ? events.length : events.findLastIndex((e) => e.seq < before) + 1
  const limit = opts.conversation ? MAX_CHAT_TURNS : opts.turnLimit
  let turns = 0
  for (let i = end - 1; i >= 0; i--) {
    if (events[i]!.type !== 'turn/start') continue
    turns++
    if (turns >= limit || (opts.conversation && turns >= MIN_CHAT_TURNS && end - i >= CHAT_EVENT_BUDGET)) {
      // 会话头部的元数据随最早一轮返回，避免末页只有元数据。旧日志可能有无轮号的提问。
      const more = events.some((e, index) => index < i && (e.type === 'turn/start' || e.type === 'user/message'))
      return { events: events.slice(more ? i : 0, end), hasMore: more }
    }
  }
  return { events: events.slice(0, end), hasMore: false }
}
