import { describe, expect, it } from 'vitest'
import { InMemorySessionStore } from '@lcode/session'
import { asSessionId } from '@lcode/util'
import { diagnoseLoop, FAILURE_HALT, STALE_RESULT_STEER, REPEAT_HALT, REPEAT_NOTICE, REPEAT_STEER } from './loop-diagnosis.ts'

function store(): InMemorySessionStore {
  return new InMemorySessionStore(asSessionId('loop-diagnosis'))
}

function toolCall(session: InMemorySessionStore, turn: number, step: number, callId: string, name: string, args: Record<string, string>): void {
  session.append({ type: 'tool/call', data: { turn, step, callId, name, arguments: JSON.stringify(args) } })
}

function toolResult(session: InMemorySessionStore, turn: number, step: number, callId: string, isError: boolean, content = 'ok'): void {
  session.append({
    type: 'tool/result',
    data: {
      turn,
      step,
      message: { role: 'user', content, toolCallId: callId, isError },
    },
  })
}

/** 造 n 步完全相同的调用。 */
function repeatedCalls(session: InMemorySessionStore, n: number, args: Record<string, string> = { path: 'same.ts' }): void {
  session.append({ type: 'turn/start', data: { turn: 1 } })
  for (let step = 1; step <= n; step += 1) {
    session.append({ type: 'step/start', data: { turn: 1, step } })
    toolCall(session, 1, step, `call-${step}`, 'read', args)
    toolResult(session, 1, step, `call-${step}`, false)
    session.append({ type: 'step/end', data: { turn: 1, step } })
  }
}

describe('停滞检测', () => {
  it('缺失回合或工具名的历史数据不触发误报', () => {
    expect(diagnoseLoop([])).toBeUndefined()
    expect(diagnoseLoop([{ type: 'turn/start', data: {} } as never])).toBeUndefined()
    const session = store()
    session.append({ type: 'turn/start', data: { turn: 1 } })
    expect(diagnoseLoop([...session.events(), { type: 'tool/call', data: { turn: 1 } } as never])).toBeUndefined()
  })

  it('连续返回相同的结构化结果时提醒调整，连续不同错误达到上限时暂停', () => {
    const session = store()
    session.append({ type: 'turn/start', data: { turn: 1 } })
    for (let step = 1; step <= STALE_RESULT_STEER; step++) {
      session.append({ type: 'tool/result', data: { turn: 1, step, message: {
        role: 'user', toolCallId: 'id' + step, isError: false, content: [{ type: 'text', text: 'same' }],
      } } })
    }
    expect(diagnoseLoop(session.events())).toMatchObject({ kind: 'stale-result', severity: 'steer' })
    for (let step = 1; step <= FAILURE_HALT; step++) toolResult(session, 1, step, 'bad' + step, true, 'error-' + step)
    expect(diagnoseLoop(session.events())).toMatchObject({ kind: 'consecutive-failures', severity: 'halt' })
  })

  it('诊断不完整或不可序列化的适配器数据不会中止任务', () => {
    const session = store()
    session.append({ type: 'turn/start', data: { turn: 1 } })
    const results = [undefined, 1n].map(content => ({ type: 'tool/result', data: { turn: 1, message: { content } } } as never))
    expect(diagnoseLoop([...session.events(), ...results])).toBeUndefined()
  })

  it('正常推进不报', () => {
    const session = store()
    session.append({ type: 'turn/start', data: { turn: 1 } })
    for (let step = 1; step <= 5; step += 1) {
      session.append({ type: 'step/start', data: { turn: 1, step } })
      toolCall(session, 1, step, `call-${step}`, 'read', { path: `file-${step}.ts` })
      toolResult(session, 1, step, `call-${step}`, false, `content-${step}`)
      session.append({ type: 'step/end', data: { turn: 1, step } })
    }
    expect(diagnoseLoop(session.events())).toBeUndefined()
  })

  it('步数很多但每步都在变 → 不报（这正是不能用步数当判据的原因）', () => {
    const session = store()
    session.append({ type: 'turn/start', data: { turn: 1 } })
    for (let step = 1; step <= 200; step += 1) {
      session.append({ type: 'step/start', data: { turn: 1, step } })
      toolCall(session, 1, step, `call-${step}`, 'read', { path: `f${step}.ts` })
      toolResult(session, 1, step, `call-${step}`, false, `distinct-${step}`)
      session.append({ type: 'step/end', data: { turn: 1, step } })
    }
    expect(diagnoseLoop(session.events())).toBeUndefined()
  })

  it('重复 3 次 → notice（只记录）', () => {
    const session = store()
    repeatedCalls(session, REPEAT_NOTICE)
    const result = diagnoseLoop(session.events())
    expect(result?.kind).toBe('repeated-call')
    expect(result?.severity).toBe('notice')
    expect(result?.count).toBe(REPEAT_NOTICE)
  })

  it('重复 6 次 → steer（注入提醒）', () => {
    const session = store()
    repeatedCalls(session, REPEAT_STEER)
    const result = diagnoseLoop(session.events())
    expect(result?.severity).toBe('steer')
    expect(result?.tool).toBe('read')
  })

  it('重复 10 次 → halt（终止）', () => {
    const session = store()
    repeatedCalls(session, REPEAT_HALT)
    const result = diagnoseLoop(session.events())
    expect(result?.severity).toBe('halt')
  })

  it('连续相同结果 → stale-result', () => {
    const session = store()
    session.append({ type: 'turn/start', data: { turn: 1 } })
    for (let step = 1; step <= 5; step += 1) {
      session.append({ type: 'step/start', data: { turn: 1, step } })
      // 参数不同（不算 repeated-call），但结果完全一样
      toolCall(session, 1, step, `call-${step}`, 'grep', { pattern: `p${step}` })
      toolResult(session, 1, step, `call-${step}`, false, 'identical output')
      session.append({ type: 'step/end', data: { turn: 1, step } })
    }
    const result = diagnoseLoop(session.events())
    expect(result?.kind).toBe('stale-result')
    expect(result?.count).toBe(5)
  })

  it('连续失败 → consecutive-failures', () => {
    const session = store()
    session.append({ type: 'turn/start', data: { turn: 1 } })
    for (let step = 1; step <= 4; step += 1) {
      session.append({ type: 'step/start', data: { turn: 1, step } })
      toolCall(session, 1, step, `call-${step}`, 'shell', { cmd: `c${step}` })
      toolResult(session, 1, step, `call-${step}`, true, `err-${step}`)
      session.append({ type: 'step/end', data: { turn: 1, step } })
    }
    const result = diagnoseLoop(session.events())
    expect(result?.kind).toBe('consecutive-failures')
    expect(result?.severity).toBe('steer')
  })

  it('只看最后一个 turn', () => {
    const session = store()
    repeatedCalls(session, 10)
    session.append({ type: 'turn/end', data: { turn: 1, reason: 'completed' } })
    // 第二轮正常
    session.append({ type: 'turn/start', data: { turn: 2 } })
    session.append({ type: 'step/start', data: { turn: 2, step: 1 } })
    session.append({ type: 'step/end', data: { turn: 2, step: 1 } })
    expect(diagnoseLoop(session.events())).toBeUndefined()
  })
})
