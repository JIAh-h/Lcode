import { useCallback, useEffect, useState } from 'react'
import { t } from '../i18n/index.ts'

/**
 * 编排状态条（docs/26 §6 / §5.4）。
 *
 * ## 它解决的两个问题
 *
 * 1. **看不见**：Router 派出去的 worker 在后台跑，用户不知道它派了几个、还在不在跑。
 *    没有这个条，用户只会在几分钟后突然收到一条汇报，不知道中间发生了什么。
 * 2. **停不下来**：`orchestration.cancel(taskId)` 早就实现了，但没有出口——
 *    派出去的任务收不回来，这不能上线。
 *
 * 下拉列表同时展示在途任务和可回放的验收结果。
 */

interface WorkerView {
  readonly taskId: string
  readonly workerSessionId: string
  readonly state: 'running' | 'settled' | 'interrupted'
  readonly task: string
  readonly outcome?: 'completed' | 'failed' | 'cancelled' | 'needs-input' | undefined
  readonly preview?: boolean | undefined
  readonly acceptance?: { readonly status: 'passed' | 'failed' | 'unverified'; readonly reasons: readonly string[] } | undefined
}

/** 缺少验收字段的旧日志保持未知，避免把执行结束展示成目标已达成。 */
export function workerAcceptance(worker: Pick<WorkerView, 'acceptance' | 'outcome'>) {
  return worker.acceptance ?? {
    status: worker.outcome === 'completed' ? 'unverified' as const : undefined,
    reasons: worker.outcome === 'completed' ? ['此记录没有任务验收结果'] : [],
  }
}

function statusLabel(worker: WorkerView) {
  if (worker.preview) return t('预演')
  if (worker.state === 'interrupted') return t('已中断，待核实')
  if (worker.outcome === 'needs-input') return t('等待回复')
  if (worker.state === 'running') return t('运行中')
  if (worker.outcome === 'cancelled') return t('已取消')
  if (worker.outcome !== 'completed') return t('失败')
  const { status } = workerAcceptance(worker)
  if (status === 'passed') return t('验收通过')
  if (status === 'failed') return t('验收未通过')
  return t('执行结束，待验收')
}

interface OrchestrationBridge {
  workers(input: unknown): Promise<unknown>
  cancelWorker(input: unknown): Promise<unknown>
}

function bridge(): OrchestrationBridge | undefined {
  return (globalThis as unknown as { lcode?: { orchestration?: OrchestrationBridge } }).lcode?.orchestration
}

export function OrchestrationBar({ sessionId }: { readonly sessionId: string }) {
  const [workers, setWorkers] = useState<readonly WorkerView[]>([])
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)

  const refresh = useCallback(async (): Promise<void> => {
    const api = bridge()
    if (api === undefined) return
    try {
      const result = (await api.workers({ routerSessionId: sessionId })) as { workers?: readonly WorkerView[] } | null
      setWorkers(result?.workers ?? [])
    } catch {
      // 会话可能不是 Router，或主进程还没装配好：保持上一次结果即可
    }
  }, [sessionId])

  useEffect(() => {
    void refresh()
    // 在途状态变化快，但要克制：2s 一次足够看出"还在不在跑"，又不会持续刷 IPC
    const timer = window.setInterval(() => void refresh(), 2000)
    return () => window.clearInterval(timer)
  }, [refresh])

  const running = workers.filter((worker) => worker.state === 'running')
  const pending = workers.filter(worker => worker.state === 'interrupted' ||
    (worker.outcome === 'completed' && workerAcceptance(worker).status === 'unverified'))
  const failed = workers.filter(worker => worker.acceptance?.status === 'failed')
  const previews = workers.filter((worker) => worker.preview === true)
  if (workers.length === 0) return null

  const cancel = (taskId: string): void => {
    const api = bridge()
    if (api === undefined) return
    setBusy(taskId)
    void api
      .cancelWorker({ taskId })
      .then(() => refresh())
      .catch(() => undefined)
      .finally(() => setBusy(null))
  }

  return (
    <div className="orchbar">
      <button
        type="button"
        className="orchchip"
        aria-expanded={open}
        title={t('编排状态：这里能看到 Router 派出去的 worker')}
        onClick={() => setOpen(!open)}
      >
        <span className="orchdot" aria-hidden="true" />
        <span>{t('worker {n}', { n: running.length })}</span>
        {pending.length > 0 && <span>{t('待核实 {n}', { n: pending.length })}</span>}
        {failed.length > 0 && <span>{t('验收未通过 {n}', { n: failed.length })}</span>}
        {previews.length > 0 && <span className="orchpreview">{t('预演 {n}', { n: previews.length })}</span>}
      </button>
      {open && (
        <div className="orchpop" role="group">
          <div className="orchpop-head">{t('Worker 任务与验收')}</div>
          {workers.map((worker) => (
            <div className="orchrow" key={worker.taskId}>
              <span className="orchrow-task" title={worker.task}>
                {worker.task}
              </span>
              <span className={`orchrow-state ${worker.state === 'running' ? 'live' : ''}`}>
                {statusLabel(worker)}
              </span>
              {worker.state === 'running' && worker.preview !== true && (
                <button
                  type="button"
                  className="mini"
                  disabled={busy === worker.taskId}
                  title={t('取消这个 worker 的当前回合（不影响 Router）')}
                  onClick={() => cancel(worker.taskId)}
                >
                  {t('取消')}
                </button>
              )}
              {worker.state === 'settled' && workerAcceptance(worker).reasons.length > 0 && (
                <details className="orchrow-acceptance">
                  <summary>{t('查看原因')}</summary>
                  {workerAcceptance(worker).reasons.map((reason, i) => <div key={i}>{reason}</div>)}
                </details>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
