import { randomUUID } from 'node:crypto'
import { controls, schedule, type Control, type Draft, type Rule, type Run, type Scope, type Snapshot } from '@lcode/automation'
import { normalizePath } from '@lcode/util'
import { Actions, type Dependencies } from './actions.ts'
import { Journal } from './journal.ts'
import { sample } from './triggers.ts'

const message = (e: unknown) => String(e instanceof Error ? e.message : e).slice(0, 2048)
const active = (r: Rule) => r.status === 'enabled' || r.status === 'trial'
const same = (a: Scope, b: Scope) => JSON.stringify(a) === JSON.stringify(b)

export class Automation {
  private readonly journal: Journal
  readonly actions: Actions
  private timer?: NodeJS.Timeout
  private inflight: Promise<void> | undefined
  private stopped = false
  private readonly pending = new Map<string, { value: string; at: number }>()
  private abort: AbortController | undefined
  private fault = ''

  constructor(deps: Dependencies, private readonly clock: () => number = Date.now) {
    this.journal = new Journal(deps.home)
    this.actions = new Actions(deps)
  }

  snapshot(): Snapshot {
    return this.journal.access(rules => structuredClone({
      rules: [...rules.values()].reverse(), runs: this.journal.recent(), owner: this.journal.owner, fault: this.fault,
    }))
  }

  preview(draft: Draft) {
    const scope = this.actions.scope(draft)
    this.journal.access(rules => sample(draft, rules))
    return scope
  }

  /** 调用者必须把同一份草案与权限展示给用户。试运行也需要单独同意。 */
  enable(input: Draft, confirmed: Scope, trial = false) {
    const { name, workspace, trigger, action, budget } = structuredClone(input)
    const draft = { name, workspace: normalizePath(workspace), trigger, action, budget }
    return this.journal.access(rules => {
      const now = this.clock()
      const scope = this.actions.scope(draft)
      if (!same(scope, confirmed)) throw Error('确认期间权限或插件已变化')
      if (!trial && trigger.kind === 'once' && trigger.at <= now) throw Error('请选择未来的执行时间')
      if (trigger.kind === 'file' && (action.kind === 'check' || scope.effects.some(c => c !== 'git' && c !== 'git log')))
        throw Error('文件触发仅支持摘要或无命令的查询，以免反复触发')
      const rule: Rule = {
        ...draft, id: randomUUID(), scope, status: trial ? 'trial' : 'enabled',
        since: now, cursor: now, expires: now + (trial ? 300000 : budget.days * 86400000),
        sample: sample(draft, rules),
      }
      this.journal.append('enable', now, rule)
      return rule.id
    })
  }

  control(id: string, cmd: Control) {
    this.journal.access(rules => {
      const r = rules.get(id)
      if (!r || !controls.includes(cmd) || r.status === 'revoked') throw Error('规则不存在或授权已撤销')
      const now = this.clock()
      const next = { ...r }
      const running = r.last?.status === 'running'
      if (cmd === 'revoke') next.status = 'revoked'
      else if (cmd === 'review' && r.status === 'review' && !running) next.status = 'paused'
      else if ((cmd === 'pause' || (cmd === 'cancel' && running)) && active(r)) {
        next.status = r.status === 'trial' ? 'revoked' : 'paused'
      } else if (cmd === 'resume' && r.status === 'paused' && !running) {
        this.guard(r)
        next.cursor = now
        next.sample = sample(r, rules)
        next.status = 'enabled'
      } else if (cmd === 'run' && r.status === 'enabled' && !running && !r.requested) {
        this.guard(r)
        next.requested = now
      } else throw Error('当前状态无法执行此操作')
      if (cmd === 'resume') delete next.blocked
      if (cmd !== 'run') delete next.requested
      this.journal.append(cmd, now, next)
      this.pending.delete(r.id)
    })
  }

  private guard(rule: Rule) {
    if (this.clock() >= rule.expires) throw Error('授权已过期')
    if (!same(this.actions.scope(rule), rule.scope)) throw Error('授权范围、工作区或插件版本已变化')
  }

  private due(r: Rule, now: number, rules: Map<string, Rule>) {
    if (r.status === 'trial') return { reason: '试运行' }
    if (r.requested) return { reason: '手动' }
    const t = r.trigger
    const at = schedule(t, r.since, now)
    if (at !== undefined && at > r.cursor) return { reason: '计划', cursor: at }
    if (t.kind !== 'file' && t.kind !== 'commit' && t.kind !== 'after') return
    const value = sample(r, rules)
    if (value === r.sample || !value) { this.pending.delete(r.id); return }
    if (t.kind !== 'after') {
      const pending = this.pending.get(r.id)
      if (pending?.value !== value) { this.pending.set(r.id, { value, at: now }); return }
      if (now - pending.at < 1500) return
    }
    this.pending.delete(r.id)
    return { reason: t.kind === 'after' ? '上游完成' : t.kind === 'commit' ? 'Git HEAD 变化' : '文件变化', sample: value }
  }

  private claim() {
    if (!this.journal.lead()) return
    return this.journal.access(rules => {
      const now = this.clock()
      // 同一进程的 tick 已串行，遗留 running 也可能源自上一次写入结果失败。
      for (const r of rules.values()) {
        if (r.last?.status !== 'running') continue
        this.journal.append('interrupted', now, { ...r, status: r.status === 'revoked' || r.status === 'trial' ? 'revoked' : 'review' },
          { ...r.last, status: 'unknown', finished: now, detail: '运行已中断，请先核实副作用。不会自动重试。' })
      }
      // 每次只领取一个，优先处理等待最久的规则，避免慢任务重入。
      const ordered = [...rules.values()].filter(active)
        .sort((a,b) => (a.last?.started ?? 0) - (b.last?.started ?? 0))
      for (const r of ordered) {
        let due
        try {
          if (now >= r.expires) throw Error('授权已过期')
          if (r.trigger.kind === 'commit' || r.trigger.kind === 'file') this.guard(r)
          due = this.due(r, now, rules)
          if (!due) continue
          this.guard(r)
          const d = new Date(now)
          const today = +new Date(d.getFullYear(), d.getMonth(), d.getDate())
          const month = +new Date(d.getFullYear(), d.getMonth(), 1)
          if (this.journal.count(r.id, today) >= r.budget.perDay || this.journal.count(r.id, month) >= r.budget.perMonth)
            throw Error('已达到每日或每月运行上限，预算恢复后可手动继续')
        } catch (e) {
          const next: Rule = { ...r, status: r.status === 'trial' ? 'revoked' : 'paused', blocked: message(e) }
          delete next.requested
          this.journal.append('blocked', now, next)
          continue
        }
        const run: Run = { id: randomUUID(), rule: r.id, reason: due.reason, started: now,
          status: 'running', detail: '', evidence: [] }
        const rule = { ...r, cursor: due.cursor ?? r.cursor, sample: due.sample ?? r.sample }
        delete rule.requested
        delete rule.blocked
        this.journal.append('claim', now, rule, run)
        return { rule, run }
      }
      return
    })
  }

  private async step() {
    const entry = this.claim()
    if (!entry) return
    const { rule: r, run } = entry
    const abort = this.abort = new AbortController()
    const deadline = run.started + r.budget.timeoutSeconds * 1000
    const guard = () => {
      abort.signal.throwIfAborted()
      const live = this.journal.access(rules => rules.get(r.id))
      if (this.stopped || !live || !active(live) || live.last?.id !== run.id) throw Error('授权已撤销或运行已停止')
      if (this.clock() >= deadline) throw Error('自动化已超时')
      this.guard(r)
    }
    const watch = setInterval(() => {
      try { guard() } catch (e) { abort.abort(e) }
    }, 300)
    let started = false
    let calls = 0
    const evidence: string[] = []
    let status: Run['status'] = 'failed'
    let detail = ''
    try {
      guard()
      const result = await this.actions.execute(r, r.scope, {
        guard, signal: abort.signal, started: () => {
          started = true
          this.journal.access(rules => this.journal.append('effect', this.clock(), rules.get(r.id)!,
            { ...run, evidence: [...evidence] }))
        },
        charge: line => {
          guard()
          if (++calls > r.budget.calls) throw Error('单次调用预算耗尽')
          evidence.push(line)
        },
        record: line => evidence.push(line),
      })
      guard()
      status = result.failed ? 'failed' : 'completed'
      detail = [result.failed, result.output].filter(Boolean).join('\n')
    } catch (e) {
      status = started ? 'unknown' : abort.signal.aborted ? 'cancelled' : 'failed'
      detail = message(abort.signal.reason ?? e)
    } finally {
      clearInterval(watch)
      this.abort = undefined
    }
    this.journal.access(rules => {
      const now = this.clock()
      const next = { ...rules.get(r.id)! }
      if (next.status !== 'revoked') {
        if (r.status === 'trial') next.status = 'completed'
        else if (status === 'unknown') next.status = 'review'
        else if (r.trigger.kind === 'once' && run.reason === '计划') next.status = 'completed'
      }
      this.journal.append('finish', now, next, { ...run, status, detail, evidence, finished: now })
    })
  }

  tick() {
    if (this.stopped) throw Error('调度器已退出')
    return this.inflight ??= this.step().finally(() => { this.inflight = undefined })
  }
  start() {
    if (this.timer || this.stopped) return
    const poll = () => {
      if (!this.inflight) void this.tick().then(() => { this.fault = '' }, e => { this.fault = message(e) })
    }
    this.timer = setInterval(poll, 2000)
    poll()
  }
  async close() {
    this.stopped = true
    clearInterval(this.timer)
    this.abort?.abort(Error('调度器退出'))
    try { await this.inflight } finally { this.journal.close() }
  }
}
