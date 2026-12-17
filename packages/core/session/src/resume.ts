import type { SessionEvent } from './types.ts'

/** 只有最后一次执行可以继续。旧版恢复器已在 JSONL 中写入 aborted。 */
export function resumableEnd(event: SessionEvent | undefined): event is SessionEvent<'turn/end'> {
  if (event?.type !== 'turn/end') return false
  const { reason, recoverable } = event.data
  return reason === 'cancelled' || reason === 'interrupted' || reason === 'aborted' ||
    (reason === 'error' && recoverable === true)
}

/** 仅供用户主动发起续跑。工具结果未知时不得把「缺少结果」当成「肯定没有执行」。 */
export function deriveResumePoint(events: readonly SessionEvent[]) {
  const end = events.findLast(e => e.type === 'turn/start' || e.type === 'turn/end' || e.type === 'session/rewound' || e.type === 'user/message')
  if (!resumableEnd(end)) return undefined
  const turn = end.data.turn
  const start = events.findLastIndex(e => e.type === 'turn/start' && e.data.turn === turn)
  if (start < 0) return undefined
  const calls = new Map<string, string>()
  let completed = 0
  for (const event of events.slice(start)) {
    if (event.type === 'tool/call') calls.set(event.data.callId, event.data.name)
    if (event.type !== 'tool/result' || (event.surfaceOp && event.surfaceOp !== 'append')) continue
    const { message, error, meta } = event.data
    if (meta && typeof meta === 'object' && 'repaired' in meta && meta.repaired === true) continue
    if (error?.code === 'ET-ABORTED' && !(meta && typeof meta === 'object' && 'skipped' in meta && meta.skipped)) continue
    calls.delete(message.toolCallId)
    if (!message.isError) completed++
  }
  return { turn, reason: end.data.reason, completed, uncertain: [...new Set(calls.values())] }
}
