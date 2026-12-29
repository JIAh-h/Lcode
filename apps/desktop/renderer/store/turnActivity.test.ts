import { describe, expect, it } from 'vitest'
import type { SessionEvent } from '@lcode/session'
import { activeStream, publicDelta } from '../../electron/public-stream.ts'
import { activeActivity, pairCalls, turnEntries } from './turnActivity.ts'

const event = (seq: number, type: string, data: unknown = {}) =>
  ({ type, seq, time: 1000 + seq, data }) as SessionEvent
const start = event(0, 'turn/start', { turn: 1 })
const message = (seq: number, text: string) =>
  event(seq, 'assistant/message', { message: { content: [{ type: 'text', text }] } })
const call = (seq: number, name: string, args = {}, step = 1) =>
  event(seq, 'tool/call', { turn: 1, step, name, callId: 'id', arguments: JSON.stringify(args) })
const result = (seq: number, meta = {}, isError = false, step = 1) =>
  event(seq, 'tool/result', { turn: 1, step, meta, message: { toolCallId: 'id', isError } })
const ask = event(2, 'approval/asked', { callId: 'id' })
const allow = event(3, 'approval/decided', { callId: 'id', result: 'allowed-once' })
const chunk = (seq: number, type: string, text: string) =>
  event(seq, 'assistant/chunk', { chunk: { type, text } }) as SessionEvent<'assistant/chunk'>
const entries = (events: SessionEvent[]) => turnEntries(events, pairCalls(events).results)

describe('对话过程', () => {
  it('按原序保留说明和答案，工具空消息不打断分组，一个文件只计一次', () => {
    const items = entries([
      start, message(1, '方向'), call(2, 'read', { path: 'a' }), result(3), message(4, '  '),
      call(5, 'read'), result(6, { path: 'a' }), call(7, 'grep'), result(8),
      event(9, 'assistant/message', { message: { content: [{ type: 'tool-call' }] } }),
      call(10, 'code_search'), result(11), message(12, '发现'), call(13, 'glob'), result(14), message(15, '结论'),
    ])
    expect(items.map(item => item.kind === 'item' ? item.event.seq : item.kind)).toEqual([1, 'explore', 12, 'explore', 15])
    expect(items[1]).toMatchObject({ files: new Set(['a']), searches: 2 })
    expect(items[3]).toMatchObject({ searches: 1 })
  })

  it('保留失败、不完整、审批、插件和待处理卡片，不将它们合并为成功操作', () => {
    const events = [start, call(1, 'edit'), ask, allow, result(4, { path: 'a' }),
      call(5, 'write', { path: 'a' }), result(6), call(7, 'grep'), result(8, { skipped: 1 }),
      call(9, 'read'), result(10, {}, true), call(11, 'plugin_call'), result(12), call(13, 'read')]
    // 调用先入日志，审批是两次修改之间的边界，不能吞掉首次调用。
    expect(entries(events).map(item => item.kind === 'item' ? item.event.seq : item.kind)).toEqual(['edit', 2, 'edit', 7, 9, 11, 13])
    expect(pairCalls(events).approvals.get(2)).toBe(allow)
  })

  it('已完成且后续查到相关文件时，缺失路径的搜索只在展开过程后显示', () => {
    const probe = call(1, 'grep', { path: '.git/packed-refs', pattern: 'v0' })
    const miss = event(2, 'tool/result', {
      turn: 1, step: 1, message: { toolCallId: 'id', isError: true },
      error: { code: 'ET-INVALID_ARGS' }, meta: { diagnostic: '搜索路径不存在：D:/repo/.git/packed-refs' },
    })
    const read = call(3, 'read', { path: '.git/refs/heads/master' })
    const ok = result(4, { path: 'D:/repo/.git/refs/heads/master' })
    const reply = message(5, '版本说明')
    const done = event(6, 'turn/end', { turn: 1, reason: 'completed' })
    const log = [start, probe, miss, read, ok, reply, done]
    const grouped = entries(log)
    expect(grouped).toHaveLength(2)
    expect(grouped[0]).toMatchObject({ kind: 'explore', searches: 1, calls: [probe, read] })
    expect(pairCalls(log).results.get(1)).toBe(miss)
    expect(entries([start, probe, miss, call(3, 'grep', { pattern: 'v0' }), result(4, { total: 1 }), reply, done])[0])
      .toMatchObject({ kind: 'explore', searches: 2 })
    for (const rest of [
      [read, ok, reply], [read, ok, done], [reply, done],
      [read, result(4, { path: 'D:/other/config' }), reply, done],
      [read, result(4, { path: 'D:/repo/.git/config' }), reply, done],
      [read, ok, reply, event(6, 'turn/end', { turn: 1, reason: 'error' })],
      [read, ok, reply, event(6, 'turn/end', { turn: 2, reason: 'completed' })],
      [call(3, 'grep', { pattern: 'v0' }), result(4, { total: 0 }), reply, done],
    ]) {
      expect(entries([start, probe, miss, ...rest])[0]).toEqual({ kind: 'item', event: probe })
    }
    for (const name of ['write', 'edit', 'shell', 'read']) {
      expect(entries([start, call(1, name), miss, read, ok, reply, done])[0]?.kind).toBe('item')
    }
  })

  it('结果与相同步骤中的最近调用配对，不跨步或跨轮', () => {
    const events = [start, call(1, 'read'), result(2, {}, false, 2), call(3, 'glob', {}, 2), result(4, {}, false, 2),
      call(5, 'grep'), event(6, 'turn/start'), result(7)]
    expect([...pairCalls(events).results.keys()]).toEqual([3])
  })

  it('只聚合明确正常退出的前台命令，检查和普通命令分列', () => {
    const ok = { kind: 'foreground', exitCode: 0 }
    const run = (seq: number) => call(seq, 'shell', { command: 'pnpm test' })
    const events = [start, run(1), result(2, ok), call(3, 'shell', { command: 'git status' }), result(4, ok),
      run(5), result(6, { ...ok, aborted: true }), run(7), result(8, { ...ok, timedOut: true }),
      run(9), result(10, { ...ok, exitCode: 1 }), run(11), result(12, { kind: 'background' })]
    expect(entries(events).map(item => item.kind === 'item' ? item.event.seq : item.kind)).toEqual(['check', 'command', 5, 7, 9, 11])
  })

  it('仅在有相应事件时显示分析、执行、审批和重试，结束清空', () => {
    const header = event(1, 'request/header')
    expect(activeActivity([start, header], false)).toMatchObject({ since: 1000, phase: 'waiting' })
    expect(activeActivity([start, header], true)?.phase).toBe('analysis')
    const requested = [start, call(1, 'write'), ask]
    expect(activeActivity(requested, true)?.phase).toBe('approval')
    expect(activeActivity([...requested, allow], true)?.phase).toBe('edit')
    expect(activeActivity([...requested, event(3, 'approval/decided', { result: 'rejected' })], true)?.phase).toBe('waiting')
    expect(activeActivity([start, call(1, 'grep')], true)).toMatchObject({ phase: 'explore', pendingSeq: 1 })
    expect(activeActivity([start, call(1, 'plugin_call')], false)).toMatchObject({ phase: 'tool', pendingSeq: undefined })
    expect(activeActivity([start, result(2)], true)?.phase).toBe('waiting')
    expect(activeActivity([start, event(1, 'request/retry')], true)?.retry?.seq).toBe(1)
    expect(activeActivity([start, event(1, 'turn/end')], true)).toBeNull()
  })

  it('重进只恢复当前未完成的正文，推理仅传信号，不泄露原文或重放失败请求', () => {
    const analysis = chunk(3, 'reasoning-delta', 'hidden')
    const events = [start, chunk(1, 'text-delta', 'old'), event(2, 'request/retry'), analysis,
      chunk(4, 'text-delta', 'A'), chunk(5, 'text-delta', 'B')]
    expect(publicDelta(analysis)).toEqual({ type: 'reasoning-delta', seq: 3 })
    expect(publicDelta(chunk(6, 'tool-call-delta', 'private'))).toBeUndefined()
    expect(activeStream(events)).toEqual({ through: 5, reasoning: true, text: 'AB' })
    for (const boundary of ['assistant/message', 'turn/end', 'request/header', 'step/start', 'turn/start']) {
      expect(activeStream([...events, event(6, boundary)])).toEqual({ through: 6, reasoning: false, text: '' })
    }
  })
})
