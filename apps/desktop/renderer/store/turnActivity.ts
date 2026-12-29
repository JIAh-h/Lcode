import { isTaskCheckCommand, type ContentBlock, type SessionEvent } from '@lcode/session'

type Call = SessionEvent<'tool/call'>
type Result = SessionEvent<'tool/result'>
type GroupKind = 'explore' | 'edit' | 'check' | 'command'
export type ActivityGroup = {
  kind: GroupKind
  calls: Call[]
  files: Set<string>
  searches: number
}
export type TurnEntry = ActivityGroup | { kind: 'item'; event: SessionEvent }

function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? value as Record<string, unknown> : {}
}
function args(call: Call) {
  try { return record(JSON.parse(call.data.arguments)) } catch { return {} }
}

function kindOf(call: Call): GroupKind | undefined {
  switch (call.data.name) {
    case 'read': case 'grep': case 'glob': case 'code_search': return 'explore'
    case 'edit': case 'write': return 'edit'
    case 'shell': return isTaskCheckCommand(args(call)['command']) ? 'check' : 'command'
    default: return undefined
  }
}

/** 同一模型可在不同请求中复用调用 ID。结果只配对本轮最近的那次调用。 */
export function pairCalls(events: readonly SessionEvent[]) {
  const results = new Map<number, Result>()
  const approvals = new Map<number, SessionEvent<'approval/decided'>>()
  const calls = new Map<string, Call>()
  const asked = new Map<string, number>()
  for (const event of events) {
    switch (event.type) {
      case 'turn/start': calls.clear(); asked.clear(); break
      case 'tool/call': calls.set(event.data.callId, event); break
      case 'tool/result': {
        const id = event.data.message.toolCallId
        const call = calls.get(id)
        if (call && call.data.turn === event.data.turn && call.data.step === event.data.step) {
          results.set(call.seq, event)
          calls.delete(id)
        }
        break
      }
      case 'approval/asked': asked.set(event.data.callId, event.seq); break
      case 'approval/decided': {
        const seq = asked.get(event.data.callId)
        if (seq !== undefined) approvals.set(seq, event)
        asked.delete(event.data.callId)
        break
      }
    }
  }
  return { results, approvals }
}

function hasVisibleContent(content: string | readonly ContentBlock[]) {
  if (typeof content === 'string') return !!content.trim()
  return content.some(block => block.type === 'text' ? !!block.text.trim()
    : block.type === 'image' || block.type === 'image-ref' || block.type === 'file-ref' || block.type === 'skill')
}

/**
 * 仅将已被后续查阅覆盖的路径探查收回过程。轮次完成本身不能证明工具成功。
 * 保留原始调用和结果，展开过程或查看执行轨迹时仍显示本次错误。
 */
function supersededSearch(
  call: Call,
  result: Result,
  events: readonly SessionEvent[],
  results: ReadonlyMap<number, Result>,
): boolean {
  const end = events.at(-1)
  if (end?.type !== 'turn/end' || end.data.turn !== call.data.turn || end.data.reason !== 'completed') return false
  const meta = record(result.data.meta)
  const diagnostic = meta['diagnostic']
  const prefix = '搜索路径不存在：'
  if (call.data.name !== 'grep' || result.data.error?.code !== 'ET-INVALID_ARGS' || meta['uncertain'] === true ||
      typeof diagnostic !== 'string' || !diagnostic.startsWith(prefix)) return false
  const path = diagnostic.slice(prefix.length)
  const refs = path.endsWith('/.git/packed-refs') ? path.slice(0, -'packed-refs'.length) + 'refs/' : undefined
  const pattern = args(call)['pattern']
  let foundAt = -1
  for (const event of events) {
    if (event.seq <= call.seq) continue
    if (event.type === 'approval/asked') return false
    if (event.type === 'assistant/message' && foundAt > 0 && event.seq > foundAt &&
        hasVisibleContent(event.data.message.content)) return true
    if (event.type !== 'tool/call') continue
    if (event.data.turn !== call.data.turn || kindOf(event) !== 'explore') return false
    const next = results.get(event.seq)
    if (!next || next.seq <= result.seq || next.data.error || next.data.message.isError) continue
    const info = record(next.data.meta)
    if (info['skipped'] || info['uncertain']) continue
    const readPath = info['path']
    // 同目录里任意文件可读不能证明已经找到了替代来源。Git 引用有合并和独立两种存储形式。
    const relatedRead = event.data.name === 'read' && typeof readPath === 'string' &&
      (readPath === path || (refs !== undefined && readPath.startsWith(refs)))
    const retried = event.data.name === 'grep' && typeof pattern === 'string' &&
      args(event)['pattern'] === pattern && typeof info['total'] === 'number' && info['total'] > 0
    if (relatedRead || retried) foundAt = next.seq
  }
  return false
}

/** 公开文字、授权、未解决的错误与插件卡片都是分组边界。 */
export function turnEntries(events: readonly SessionEvent[], results: ReadonlyMap<number, Result>): TurnEntry[] {
  const entries: TurnEntry[] = []
  for (const event of events) {
    if (event.type === 'assistant/message' && !hasVisibleContent(event.data.message.content)) continue
    if (event.type !== 'tool/call') {
      if (event.type === 'assistant/message' || event.type === 'approval/asked') entries.push({ kind: 'item', event })
      continue
    }
    const result = results.get(event.seq)
    const kind = kindOf(event)
    const meta = record(result?.data.meta)
    const path = event.data.name === 'read' || kind === 'edit' ? meta['path'] || args(event)['path'] : undefined
    if (!kind || !result ||
        ((result.data.error || result.data.message.isError) && !supersededSearch(event, result, events, results)) ||
        ((kind === 'check' || kind === 'command') &&
          (meta['kind'] !== 'foreground' || meta['exitCode'] !== 0 || meta['timedOut'] || meta['aborted'])) ||
        ((kind === 'edit' || event.data.name === 'read') && (typeof path !== 'string' || !path)) ||
        (typeof meta['skipped'] === 'number' && meta['skipped'] > 0)) {
      entries.push({ kind: 'item', event })
      continue
    }
    const prev = entries.at(-1)
    const group: ActivityGroup = prev?.kind === kind ? prev : { kind, calls: [], files: new Set(), searches: 0 }
    if (group !== prev) entries.push(group)
    group.calls.push(event)
    if (typeof path === 'string') group.files.add(path)
    else if (kind === 'explore') group.searches++
  }
  return entries
}

export type ActivityPhase = 'waiting' | 'analysis' | 'approval' | 'tool' | GroupKind

/** 只依据未结束的轮次取状态；计时从 turn/start 开始，重进会话不重置。 */
export function activeActivity(events: readonly SessionEvent[], reasoning: boolean) {
  const start = events.findLast(event => event.type === 'turn/start' || event.type === 'turn/end')
  if (start?.type !== 'turn/start') return null
  let phase: ActivityPhase = 'waiting'
  let current: Call | undefined
  let retry: SessionEvent<'request/retry'> | undefined
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]!
    if (event.seq <= start.seq) break
    if (event.type === 'approval/asked') { phase = 'approval'; break }
    if (event.type === 'approval/decided') {
      if (event.data.result !== 'allowed-once') break
      current = events.findLast((e): e is Call => e.type === 'tool/call' && e.seq > start.seq && e.data.callId === event.data.callId)
      break
    }
    if (event.type === 'tool/call') { current = event; break }
    if (event.type === 'request/retry') { retry = event; break }
    if (event.type === 'request/header' || event.type === 'step/start') { phase = reasoning ? 'analysis' : 'waiting'; break }
    if (event.type === 'assistant/message' || event.type === 'tool/result') break
  }
  if (current) phase = kindOf(current) ?? 'tool'
  // 快速读写只显示状态行，避免待执行卡片在结果合并时反复撑高对话。
  return { phase, since: start.time, retry, pendingSeq: phase === 'tool' ? undefined : current?.seq }
}
