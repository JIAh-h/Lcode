import { ERROR_CODES } from '@lcode/util'

/** 只描述副作用上界，不代表已获得授权。未知操作按可能产生外部副作用处理。 */
export type ToolEffect = 'read' | 'check' | 'write' | 'external'
export type ToolStatus = {
  sessionId: string
  agentId?: string
  turn?: number
  step?: number
  callId: string
  rootCallId: string
  parentCallId?: string
  name: string
  effect: ToolEffect
  phase: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled' | 'timeout'
}
export interface ToolExecution {
  readonly identity: Readonly<Omit<ToolStatus, 'phase'>>
  readonly signal: AbortSignal
  child<T>(name: string, effect: ToolEffect, run: (execution: ToolExecution) => Promise<T>): Promise<T>
}

function fault(code: string, message: string) {
  return Object.assign(new Error(message), { code })
}

/** 只持有进行中的调用。终态随根工具结果落盘，参数、返回值及授权对象都不进入调用链。 */
export class ToolExecutions {
  private active = new Map<string, { row: ToolStatus; controller: AbortController }>()

  status(sessionId: string): readonly ToolStatus[] {
    return [...this.active.values()].filter(x => x.row.sessionId === sessionId).map(x => ({ ...x.row }))
  }

  cancel(sessionId: string, callId: string): boolean {
    const running = this.active.get(JSON.stringify([sessionId, callId]))
    if (!running || running.controller.signal.aborted) return false
    running.controller.abort()
    return true
  }

  async run<T>(row: ToolStatus, parent: AbortSignal, trace: ToolStatus[],
    run: (execution: ToolExecution, start: (ms?: number) => void) => Promise<T>): Promise<T> {
    const key = JSON.stringify([row.sessionId, row.callId])
    if (this.active.has(key)) throw fault(ERROR_CODES.EC_CONFLICT, '调用标识已在此会话使用')
    const controller = new AbortController()
    const lifetime = new AbortController()
    const signal = AbortSignal.any([parent, controller.signal])
    if (signal.aborted) throw fault(ERROR_CODES.ET_ABORTED_BEFORE_DISPATCH, '调用已取消')
    trace.push(row)
    this.active.set(key, { row, controller })
    let timer: ReturnType<typeof setTimeout> | undefined
    let timeout = false
    const start = (ms?: number) => {
      signal.throwIfAborted()
      row.phase = 'running'
      if (ms !== undefined) timer = setTimeout(() => {
        timeout = true
        controller.abort()
      }, ms)
    }
    const { phase: _, ...identity } = row
    const execution: ToolExecution = Object.freeze({
      identity: Object.freeze(identity), signal,
      child: async <U>(name: string, effect: ToolEffect, body: (ctx: ToolExecution) => Promise<U>) => {
        signal.throwIfAborted()
        lifetime.signal.throwIfAborted()
        if (row.effect !== 'external' && effect !== 'read' && effect !== row.effect)
          throw fault(ERROR_CODES.ET_DENIED, '子调用不能扩大父调用的权限')
        if (trace.length >= 128) throw fault(ERROR_CODES.ET_DENIED, '子调用数量超限')
        return this.run({ ...identity, parentCallId: row.callId, callId: row.rootCallId + ':' + trace.length,
          name, effect, phase: 'running' }, AbortSignal.any([signal, lifetime.signal]), trace, body)
      },
    })
    let rejectAbort: (error: unknown) => void
    const cancelled = new Promise<never>((_, reject) => { rejectAbort = reject })
    const abort = () => rejectAbort(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    const settle = async () => {
      try {
        const result = await Promise.race([run(execution, start), cancelled])
        signal.throwIfAborted()
        row.phase = 'completed'
        return result
      } catch (error) {
        row.phase = timeout ? 'timeout' : signal.aborted ? 'cancelled' : 'failed'
        if (timeout) throw fault(ERROR_CODES.ET_TIMEOUT, '工具执行超时，操作结果待核实')
        if (signal.aborted) throw fault(ERROR_CODES.ET_ABORTED, '工具调用已取消')
        throw error
      }
    }
    return settle().finally(() => {
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
      lifetime.abort()
      this.active.delete(key)
    })
  }
}
