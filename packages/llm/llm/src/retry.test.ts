import { afterEach, describe, expect, it, vi } from 'vitest'
import { ERROR_CODES, LcodeErrorImpl } from '@lcode/util'
import type { LlmAdapter, PreparedCall } from './types.ts'
import { httpRetryInfo, streamWithRetry } from './retry.ts'

const call: PreparedCall = {
  provider: 'local', model: 'test', request: { endpoint: 'https://test.invalid', headers: {}, body: {} },
  retryPolicy: { maxAttempts: 3, baseDelayMs: 500, shouldRetry: () => true },
}
function temporary(code = ERROR_CODES.EL_RATE_LIMITED, ms = 1000) {
  return new LcodeErrorImpl({ code, message: 'transient', userMessage: 'busy', retryable: true, details: { retryAfterMs: ms } })
}
function mockStream(fn: LlmAdapter['stream']) {
  return { stream: vi.fn(fn) } as unknown as LlmAdapter
}

afterEach(() => vi.useRealTimers())

describe('模型传输重试', () => {
  it('处理秒、HTTP 日期和额度不足，拒绝重试鉴权和永久故障', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
    const info = (hint: string, status = 429, body = '') => httpRetryInfo(new Response('', { status, headers: { 'Retry-After': hint } }), body)
    expect(info('1.5').details.retryAfterMs).toBe(1500)
    expect(info('Thu, 01 Jan 2026 00:00:12 GMT').details.retryAfterMs).toBe(12000)
    expect(info('invalid').details.retryAfterMs).toBe(0)
    expect(info('1', 429, 'insufficient_quota').retryable).toBe(false)
    for (const status of [400,401,403,404,422,501]) expect(info('1', status).retryable).toBe(false)
    for (const status of [408,429,500,502,503,504,529]) expect(info('1', status).retryable).toBe(true)
  })

  it('首包前限流，同一适配器的新请求也遵守等待窗口', async () => {
    vi.useFakeTimers()
    let count = 0
    const adapter = mockStream(async function* () {
      if (++count === 1) throw temporary()
      yield { type: 'text-delta', text: 'ok' }
    })
    const signal = new AbortController().signal
    const notice = vi.fn()
    const first = streamWithRetry(adapter, call, signal, notice).next()
    await vi.advanceTimersByTimeAsync(0)
    const peer = streamWithRetry(adapter, call, signal, notice).next()
    await vi.advanceTimersByTimeAsync(999)
    expect(count).toBe(1)
    await vi.advanceTimersByTimeAsync(1)
    const expected = { value: { type: 'text-delta', text: 'ok' }, done: false }
    expect(await Promise.all([first, peer])).toEqual([expected, expected])
    expect(notice.mock.calls.map(([item]) => item.attempt)).toEqual([2, 1])
  })

  it('限流计时器提前唤醒时补足等待，同一次请求尝试只通知一次', async () => {
    vi.useFakeTimers()
    let count = 0
    const adapter = mockStream(async function* () {
      if (++count === 1) throw temporary()
      yield { type: 'text-delta', text: 'ok' }
    })
    const notice = vi.fn()
    const result = streamWithRetry(adapter, call, new AbortController().signal, notice).next()
    await vi.advanceTimersByTimeAsync(0)
    // 模拟定时器到期时，系统时钟距限流截止时间仍差 1 ms。
    vi.setSystemTime(Date.now() - 1)
    await vi.advanceTimersByTimeAsync(1000)
    expect(count).toBe(1)
    await vi.advanceTimersByTimeAsync(1)
    expect((await result).value).toEqual({ type: 'text-delta', text: 'ok' })
    expect(count).toBe(2)
    expect(notice.mock.calls.map(([event]) => event.attempt)).toEqual([2])
  })

  it('达到尝试上限后保留原始错误', async () => {
    vi.useFakeTimers()
    const error = temporary()
    const adapter = mockStream(async function* () { throw error })
    const notice = vi.fn()
    const result = streamWithRetry(adapter, call, new AbortController().signal, notice).next()
    const checked = expect(result).rejects.toBe(error)
    await vi.runAllTimersAsync()
    await checked
    expect(adapter.stream).toHaveBeenCalledTimes(3)
    expect(notice).toHaveBeenCalledTimes(2)
  })

  it('等待可立即取消，超预算不会提前发请求，流中断不拼接新回复', async () => {
    const controller = new AbortController()
    const failed = mockStream(async function* () { throw temporary() })
    const waiting = streamWithRetry(failed, call, controller.signal, () => queueMicrotask(() => controller.abort())).next()
    await expect(waiting).rejects.toMatchObject({ name: 'AbortError' })
    expect(failed.stream).toHaveBeenCalledOnce()
    const long = mockStream(async function* () { throw temporary(ERROR_CODES.EL_RATE_LIMITED, 31000) })
    const signal = new AbortController().signal
    await expect(streamWithRetry(long, call, signal, vi.fn()).next()).rejects.toThrow('transient')
    expect(long.stream).toHaveBeenCalledOnce()
    const partial = mockStream(async function* () { yield { type: 'text-delta', text: 'part' }; throw temporary() })
    const stream = streamWithRetry(partial, call, signal, vi.fn())
    expect((await stream.next()).value).toMatchObject({ text: 'part' })
    await expect(stream.next()).rejects.toThrow('transient')
    expect(partial.stream).toHaveBeenCalledOnce()
  })
})
