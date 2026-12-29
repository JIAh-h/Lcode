import { describe, expect, it } from 'vitest'
import { sliceEventsByTurns } from '../../electron/session-window.ts'

const history = (turns: number, size: number) =>
  Array.from({ length: turns * size }, (_, seq) => ({
    seq,
    type:
      seq % size === 0
        ? 'turn/start'
        : seq % size === 1
          ? 'user/message'
          : seq % size === size - 1
            ? 'turn/end'
            : 'tool/call',
  }))
const openChat = { turnLimit: 40, conversation: true }

describe('会话首屏按完整轮次分页', () => {
  it('轻量聊天保留 12 轮，回放保留 40 轮，分页不重不漏', () => {
    const log = history(52, 3)
    const chat = sliceEventsByTurns(log, openChat)
    expect(chat.events).toEqual(log.slice(-36))
    expect(sliceEventsByTurns(log, { turnLimit: 40 }).events).toEqual(log.slice(-120))
    const older = sliceEventsByTurns(log, { turnLimit: 20, beforeSeq: chat.events[0]!.seq })
    const first = sliceEventsByTurns(log, { turnLimit: 20, beforeSeq: older.events[0]!.seq })
    expect(chat.hasMore && older.hasMore).toBe(true)
    expect(first.hasMore).toBe(false)
    expect([...first.events, ...older.events, ...chat.events]).toEqual(log)
  })

  it('按事件密度缩小窗口，长轮和未结束的轮不被截断', () => {
    expect(sliceEventsByTurns(history(15, 60), openChat).events).toHaveLength(6 * 60)
    const dense = history(15, 120).slice(0, -1)
    expect(sliceEventsByTurns(dense, openChat).events).toEqual(dense.slice(11 * 120))
    const one = history(1, 500)
    expect(sliceEventsByTurns(one, openChat)).toEqual({ events: one, hasMore: false })
  })

  it('头部元数据不会单独变成空页，旧日志的无轮号提问仍可加载', () => {
    const log = history(12, 4)
    const header = { type: 'session/imported', seq: -1 }
    expect(sliceEventsByTurns([header, ...log], openChat).hasMore).toBe(false)
    const legacy = [{ type: 'user/message', seq: -1 }, ...log]
    expect(sliceEventsByTurns(legacy, openChat).hasMore).toBe(true)
    expect(sliceEventsByTurns(legacy, { turnLimit: 20, beforeSeq: 0 }).events).toEqual(legacy.slice(0, 1))
    expect(sliceEventsByTurns([], openChat)).toEqual({ events: [], hasMore: false })
  })
})
