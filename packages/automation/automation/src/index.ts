/** 规则、调度游标与单次运行分离。这里只放桌面、CLI 和宿主共用的可序列化契约。 */
export type Trigger =
  | { kind: 'manual' | 'commit' }
  | { kind: 'file'; path: string }
  | { kind: 'after'; rule: string }
  | { kind: 'once'; at: number }
  | { kind: 'interval'; minutes: number }
  | { kind: 'calendar'; time: string; days: number[] }

export const checks = ['node --test', 'npm test', 'pnpm test'] as const
export type Command = typeof checks[number]
export type Action =
  | { kind: 'summary' }
  | { kind: 'check'; command: Command }
  | { kind: 'plugin'; id: string; version: string; name: string; input: string }

export interface Budget {
  perDay: number
  perMonth: number
  timeoutSeconds: number
  calls: number
  days: number
}
export const defaults: Budget = { perDay: 6, perMonth: 60, timeoutSeconds: 120, calls: 8, days: 30 }
export interface Draft {
  name: string
  workspace: string
  action: Action
  trigger: Trigger
  budget: Budget
}
export interface Scope {
  trustedAt: number
  identity: string
  plugins: string[]
  effects: string[]
  fingerprint: string
}
export interface Rule extends Draft {
  id: string
  status: 'enabled' | 'paused' | 'revoked' | 'review' | 'trial' | 'completed'
  scope: Scope
  expires: number
  since: number
  cursor: number
  sample: string
  requested?: number
  blocked?: string
  last?: Run
}
export type Outcome = 'running' | 'completed' | 'failed' | 'cancelled' | 'unknown' | 'blocked'
export interface Run {
  id: string
  rule: string
  reason: string
  started: number
  finished?: number
  status: Outcome
  detail: string
  evidence: string[]
}
export type Control = 'pause' | 'resume' | 'revoke' | 'run' | 'cancel' | 'review'
export const controls: Control[] = ['pause','resume','revoke','run','cancel','review']
export interface Snapshot {
  rules: Rule[]
  runs: Run[]
  owner: boolean
  fault: string
}
export interface Choice {
  id: string
  version: string
  name: string
  description: string
  unavailable?: string
}
export interface Panel extends Snapshot {
  workspaces: string[]
  actions: Choice[]
  background: boolean
  login: boolean
  canLogin: boolean
}
export type Request =
  | { op: 'list' }
  | { op: 'background' | 'login'; enabled: boolean }
  | { op: 'enable' | 'trial'; draft: Draft }
  | { op: 'control'; id: string; command: Control }

const number = (n: number, max: number, min = 1) => Number.isSafeInteger(n) && n >= min && n <= max
const text = (s: string, size: number) => typeof s === 'string' && !!s.trim() && s.length <= size &&
  !/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(s)

export function validate(d: Draft) {
  if (!d || !text(d.name, 80) || !text(d.workspace, 1024)) throw Error('请填写名称并选择已信任的工作区')
  const { action: a, trigger: t, budget: b } = d
  if (!b || !number(b.perDay, 1440) || !number(b.perMonth, 44640) ||
      !number(b.timeoutSeconds, 900) || !number(b.calls, 32) || !number(b.days, 365))
    throw Error('请检查每日、每月次数及运行限制')
  if (!(a?.kind === 'summary' || (a?.kind === 'check' && checks.includes(a.command)) ||
    (a?.kind === 'plugin' && [a.id, a.name, a.version].every(x => text(x, 128)) &&
      (a.input === '' || text(a.input, 1024))))) throw Error('不支持的自动化动作')
  if (!(t?.kind === 'manual' || t?.kind === 'commit' ||
    (t?.kind === 'file' && text(t.path, 512) && !/[\\:*?"<>|]/.test(t.path) &&
      t.path.split('/').every(x => x && !/^\.+$/.test(x))) ||
    (t?.kind === 'after' && text(t.rule, 64)) ||
    (t?.kind === 'once' && number(t.at, 8.64e15)) ||
    (t?.kind === 'interval' && number(t.minutes, 525600)) ||
    (t?.kind === 'calendar' && typeof t.time === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(t.time) &&
      Array.isArray(t.days) && t.days.length && t.days.length <= 7 && t.days.every(x => number(x, 6, 0)))))
    throw Error('请检查触发条件、项目相对路径或本地时间')
}

/** 用本地日历计算，避免按 24 小时累加引起夏令时漂移。休眠期间只补最近一次。 */
export function schedule(t: Trigger, since: number, at: number, next = false): number | undefined {
  if (t.kind === 'once') return (next ? t.at > at : t.at <= at) ? t.at : undefined
  if (t.kind === 'interval') {
    const period = t.minutes * 60000
    const count = Math.floor((at - since) / period) + Number(next)
    return count > 0 ? since + count * period : undefined
  }
  if (t.kind !== 'calendar') return
  const [hour, minute] = t.time.split(':').map(Number)
  const base = new Date(at)
  for (let i = 0; i <= 7; i++) {
    const d = new Date(base.getFullYear(), base.getMonth(), base.getDate() + (next ? i : -i), hour!, minute)
    if (t.days.includes(d.getDay()) && (next ? +d > at : +d <= at)) return +d
  }
  return
}
