import type { SessionEvent } from '@lcode/session'

/** 会话正文只接收可见文字。推理增量仅用作状态信号。 */
export function publicDelta(event: SessionEvent<'assistant/chunk'>) {
  const { chunk } = event.data
  if (chunk.type === 'text-delta') return { seq: event.seq, type: chunk.type, text: chunk.text }
  if (chunk.type === 'reasoning-delta') return { seq: event.seq, type: chunk.type }
  return undefined
}

/** 首屏剥离历史分片时，单独保留当前请求未提交的正文和游标。 */
export function activeStream(events: readonly SessionEvent[]) {
  const parts: string[] = []
  let reasoning = false
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]!
    if (event.type === 'assistant/chunk') {
      const delta = publicDelta(event)
      if (delta?.type === 'text-delta') parts.push(delta.text)
      if (delta?.type === 'reasoning-delta') reasoning = true
    } else if (event.type === 'turn/end' || event.type === 'assistant/message' || event.type === 'turn/start' ||
               event.type === 'request/header' || event.type === 'step/start' || event.type === 'request/retry') break
  }
  return { through: events.at(-1)?.seq ?? -1, text: parts.reverse().join(''), reasoning }
}
