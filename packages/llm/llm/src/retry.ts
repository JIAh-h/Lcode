import type { StreamChunk } from '@lcode/session'
import { ERROR_CODES, isLcodeError, LcodeErrorImpl } from '@lcode/util'
import type { LlmAdapter, PreparedCall } from './types.ts'

export interface RetryNotice {
  readonly attempt: number
  readonly maxAttempts: number
  readonly delayMs: number
  readonly code: string
}

const MAX_WAIT_MS = 30_000
// 只协调同一运行时内同一个适配器的限流窗口，不保存请求、凭据或会话状态。
const rateLimits = new WeakMap<LlmAdapter, number>()

/** 只提取数字状态和等待时间，供应商响应正文不进入重试事件。 */
export function httpRetryInfo(res: Response, detail = '') {
  const quota = /insufficient_quota|billing_hard_limit|credit balance is too low|余额不足|额度已用尽/i.test(detail)
  const hint = res.headers.get('retry-after')?.trim() ?? ''
  const ms = /^\d+(?:\.\d+)?$/.test(hint) ? Number(hint) * 1000 : Date.parse(hint) - Date.now()
  const retryAfterMs = Number.isFinite(ms) && ms >= 0 ? Math.ceil(ms) : 0
  const temporary = [408, 429, 500, 502, 503, 504, 529].includes(res.status)
  return {
    retryable: temporary && !quota,
    details: { httpStatus: res.status, retryAfterMs },
  }
}

function wait(ms: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const abort = (): void => {
      clearTimeout(timer)
      reject(signal.reason)
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort)
      resolve()
    }, ms)
    signal.addEventListener('abort', abort, { once: true })
  })
}

/** 最多重发同一份已准备的模型请求。出现任何流片段后，交给上层处理部分输出。 */
export async function* streamWithRetry(
  adapter: LlmAdapter, call: PreparedCall, signal: AbortSignal, notice: (event: RetryNotice) => void,
): AsyncGenerator<StreamChunk, void> {
  const policy = call.retryPolicy
  const maxAttempts = Math.min(3, Math.max(1, Math.trunc(policy.maxAttempts) || 1))
  let remaining = MAX_WAIT_MS
  let delayMs = 0
  let code: string = ERROR_CODES.EL_RATE_LIMITED
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    signal.throwIfAborted()
    delayMs = Math.max(delayMs, (rateLimits.get(adapter) ?? 0) - Date.now())
    let notified = false
    while (delayMs > 0) {
      if (delayMs > remaining) throw new LcodeErrorImpl({
        code: ERROR_CODES.EL_RATE_LIMITED, message: 'Provider cooldown exceeds retry budget',
        userMessage: '模型服务仍在限流，稍后可继续。', retryable: true,
      })
      // 定时器提前唤醒或共享限流窗口延长时，补等仍属于同一次请求尝试。
      if (!notified) {
        notice({ attempt, maxAttempts, delayMs, code })
        notified = true
      }
      await wait(delayMs, signal)
      remaining -= delayMs
      // 其它 Worker 可能延长了同一供应商的限流窗口。
      delayMs = (rateLimits.get(adapter) ?? 0) - Date.now()
    }
    signal.throwIfAborted()
    let started = false
    try {
      for await (const chunk of adapter.stream(call, signal)) {
        started = true
        yield chunk
      }
      return
    } catch (error) {
      if (started || signal.aborted || !isLcodeError(error) || !error.retryable || !policy.shouldRetry(error.code)) throw error
      const info = error.details
      const hint = info && typeof info === 'object' && !Array.isArray(info) && 'retryAfterMs' in info
        ? info.retryAfterMs : undefined
      const base = Math.max(1, policy.baseDelayMs) * 2 ** (attempt - 1)
      delayMs = Math.max(typeof hint === 'number' ? hint : 0, Math.ceil(base * (1 + Math.random() * 0.2)))
      if (!Number.isFinite(delayMs)) throw error
      code = error.code
      if (code === ERROR_CODES.EL_RATE_LIMITED) {
        rateLimits.set(adapter, Math.max(rateLimits.get(adapter) ?? 0, Date.now() + delayMs))
      }
      if (delayMs > remaining || attempt === maxAttempts) throw error
    }
  }
}
