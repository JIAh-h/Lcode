import { describe, expect, it } from 'vitest'
import type { SessionEvent } from '@lcode/session'
import { compact, contentText, elapsed, layoutTrace, matches, outputPreview, projectTrace } from './replayTimeline.ts'

function run(turn: number, offset: number, start: number): SessionEvent[] {
  const coords = { turn, step: 1 }
  const call = { ...coords, callId: 'reused', name: 'shell', arguments: '{"command":"pnpm test","cwd":"root"}' }
  const message = { role: 'user' as const, toolCallId: 'reused', content: 'result-' + turn, isError: false }
  return [
    { type: 'turn/start', seq: offset, time: start, data: { turn } },
    { type: 'user/message', seq: offset + 1, time: start, data: { role: 'user', content: 'test' } },
    { type: 'step/start', seq: offset + 2, time: start + 1, data: coords },
    { type: 'request/header', seq: offset + 3, time: start + 10, data: {
      header: { provider: 'local', model: 'replay', system: '', tools: [], systemFingerprint: '', toolsFingerprint: '' },
      reason: 'new-epoch',
    } },
    { type: 'assistant/message', seq: offset + 9, time: start + 110, data: { ...coords,
      message: { role: 'assistant', content: [{ type: 'tool_use', id: 'reused', name: 'shell', input: {} }] },
    } },
    { type: 'step/end', seq: offset + 10, time: start + 110, data: coords },
    { type: 'tool/call', seq: offset + 11, time: start + 120, data: call },
    { type: 'tool/result', seq: offset + 12, time: start + 320, data: { ...coords, message } },
    { type: 'turn/end', seq: offset + 13, time: start + 330, data: { turn, reason: 'completed' } },
  ]
}

describe('read-only session trace', () => {
  it('uses the recorded assertion instead of a plugin success message', () => {
    const events = run(1,0,0).map(e => {
      if (e.type === 'tool/call') return {...e, data:{...e.data,name:'plugin_call'}}
      if (e.type !== 'tool/result') return e
      const proof = {root:'test',target:'app.exe',mobile:false,status:'failed',
        entries:[{op:'assert',ok:false,elapsed:1,step:1,target:'Saved'}]}
      return {...e,data:{...e.data,meta:{uiProofs:[proof]},message:{...e.data.message,content:'passed'}}}
    })
    const row = projectTrace(events)[0]?.rows.find(r => r.kind === 'tool')
    expect(row?.failed).toBe(true)
    expect(outputPreview(row!)).toContain('app.exe · Saved')
  })
  it('pairs tools after step/end with their own request even with sparse seqs and reused IDs', () => {
    const turns = projectTrace([...run(1, 40, 1000), ...run(2, 60, 4000)])
    expect(turns[0]?.rows.map(r => r.kind)).toEqual(['input', 'model', 'tool'])
    expect(turns[0]?.rows[1]).toMatchObject({ start: 1010, end: 1110, text: expect.stringContaining('shell') })
    expect(turns[0]?.rows[2]).toMatchObject({ text: 'pnpm test', output: 'result-1', model: { request: { seq: 43 } } })
    expect(turns[1]?.rows[2]).toMatchObject({ output: 'result-2', model: { request: { seq: 63 } } })
  })

  it('keeps repeated step numbers distinct, including steps with no request', () => {
    const events = run(1, 0, 0).slice(0, -1)
    events.push({ type: 'step/start', seq: 14, time: 500, data: { turn: 1, step: 1 } },
      { type: 'turn/end', seq: 15, time: 600, data: { turn: 1, reason: 'error' } })
    const rows = projectTrace(events)[0]!.rows
    expect(rows[3]).toMatchObject({ seq: 14, failed: true, step: 1 })
    expect(rows[3]).not.toHaveProperty('request')
    expect(rows.filter(r => matches(r, 'issues', ''))).toEqual([rows[3]])
  })

  it('distinguishes pending, failed and completed tools and searches raw arguments as well as output', () => {
    const events = run(3, 0, 0)
    const pending = projectTrace(events.slice(0, -2))[0]!.rows[2]!
    expect(pending).toMatchObject({ failed: false })
    expect(pending.end).toBeUndefined()
    const result = events[7]!
    if (result.type !== 'tool/result') throw new Error('missing result')
    events[7] = { ...result, data: { ...result.data, message: { ...result.data.message, content: '{"stderr":"Timeout"}', isError: true } } }
    const row = projectTrace(events)[0]!.rows[2]!
    if (row.kind !== 'tool') throw new Error('missing tool')
    expect(matches(row, 'issues', 'timeout')).toBe(true)
    expect(matches(row, 'tool', 'root')).toBe(true)
    expect(matches(row, 'model', 'test')).toBe(false)
    expect(outputPreview(row)).toBe('Timeout')
    expect(row.call.data.arguments).toBe('{"command":"pnpm test","cwd":"root"}')
  })

  it('preserves rewound history, ignores compression replacements, and retains failures before the first step', () => {
    const events = run(1, 0, 0)
    events.push({ type: 'session/rewound', seq: 14, time: 600, data: {
      toSeq: 1, discarded: 14, removedPaths: [], restoredPaths: [], unrestoredPaths: [],
    } }, { type: 'turn/start', seq: 15, time: 700, data: { turn: 2 } },
    { type: 'user/message', seq: 16, time: 710, data: { role: 'user', content: 'retry' } },
    { type: 'user/message', seq: 17, time: 720, data: { role: 'user', content: 'summary' }, surfaceOp: { op: 'replace', start: 0, end: 1 } },
    { type: 'turn/end', seq: 18, time: 730, data: { turn: 2, reason: 'error', errorCode: 'NO_MODEL' } })
    const turns = projectTrace(events)
    expect(turns[0]?.rewound).toBe(true)
    expect(turns[1]?.rows.map(r => r.text)).toEqual(['retry'])
    expect(turns[1]?.end?.data.errorCode).toBe('NO_MODEL')
  })

  it('distinguishes elapsed and equal-turn scales without inventing timing for missing events', () => {
    const turns = projectTrace([...run(1, 0, 0), ...run(2, 20, 9670)])
    expect(layoutTrace(turns, 'turn').bars[3]?.left).toBe(.5)
    expect(layoutTrace(turns, 'time').bars[3]?.left).toBeCloseTo(.967)
    expect(layoutTrace(turns, 'time').bars[2]?.width).toBeCloseTo(.02)
    expect(layoutTrace(projectTrace(run(1, 0, 0).slice(0, 2)), 'time').bars[0]).toMatchObject({ left: 0, width: 0 })
    expect(elapsed(10, 9)).toBe('—')
    expect(elapsed(10)).toBe('—')
    expect(elapsed(10, 2010)).toBe('2 s')
    expect(layoutTrace([], 'turn').bars).toEqual([])
  })

  it('does not expose inline image bytes or put huge outputs in row labels', () => {
    expect(contentText([{ type: 'image', mediaType: 'image/png', data: 'private' }])).toBe('[image/png]')
    expect(compact('text\n' + 'x'.repeat(50000)).length).toBeLessThanOrEqual(320)
  })
})
