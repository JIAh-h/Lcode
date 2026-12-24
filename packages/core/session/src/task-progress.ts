import { withoutRewoundTurns } from './surface.ts'
import type { SessionEvent, TaskProgress, TaskReview, TodoItem } from './types.ts'

/** 从计划与工具事件识别项目检查，仅用于归类和验收，不授予命令执行权限。 */
export function isTaskCheckCommand(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 1024 &&
    (/^(?:(?:pnpm|npm|yarn) (?:run )?(?:test|typecheck|check|lint|build|verify)|node --test|pytest|python -m pytest|cargo test|go test)(?: [\w./@=-]+)*$/.test(value) ||
     /^node scripts\/(?:check|verify)\.[cm]?js$/.test(value) ||
     /^(?:pnpm --dir|npm --prefix|yarn --cwd) [a-zA-Z0-9_][\w.-]*(?:\/[a-zA-Z0-9_][\w.-]*)* test$/.test(value))
}

/** 普通聊天沿用上一份清单，但不跨越显式任务边界。 */
export function deriveChatTodos(log: readonly SessionEvent[]): readonly TodoItem[] {
  let latest: readonly TodoItem[] = []
  let inTask = false
  for (const event of withoutRewoundTurns(log)) {
    if (event.type === 'turn/start') inTask = false
    if (event.type === 'task/started') {
      inTask = true
      latest = []
    }
    if (event.type === 'todo/write' && !inTask) latest = event.data.todos
  }
  return latest
}

/** 交付项只引用开始事件中的原检查。后加的测试不能按序号填补无关的独立需求。 */
export function deriveDeliverables(task: Pick<TaskProgress, 'deliverables' | 'deliverablePlan' | 'checks' | 'results'>) {
  return (task.deliverables ?? []).map((text, index) => {
    const { after, check } = task.deliverablePlan?.[index] ?? {}
    const condition = check === undefined ? undefined : task.checks[check]
    const path = condition?.kind === 'fileChanged' ? condition.path : undefined
    const result = check === undefined ? undefined : task.results?.[check]
    return { text, after, path, status: path && result ? result.status : 'unverified' as const }
  })
}

/** 只显示当前回合接手的任务。回退时跟随事件边界，普通聊天不会继承上一项任务。 */
export function deriveTaskProgress(log: readonly SessionEvent[]): TaskProgress | undefined {
  const events = withoutRewoundTurns(log)
  const start = events.findLastIndex(e => e.type === 'turn/start')
  const task = events.slice(start).find(e => e.type === 'task/started')
  if (!task || task.type !== 'task/started') return undefined
  const { turn, goal, checks, constraints, repairOnce, originTurn } = task.data
  let todos = task.data.todos
  let review: TaskReview | undefined
  let repairs = 0
  let interrupted = false
  let phase: TaskProgress['phase'] = 'planning'
  const warnings: string[] = []
  for (const event of events) {
    if (event.type === 'task/repair' && event.data.turn >= originTurn) {
      repairs++
      review = undefined
    }
    if (event.seq <= task.seq) continue
    if (event.type === 'task/repair') phase = 'repairing'
    if (event.type === 'tool/call') {
      if (event.data.name === 'shell') {
        let command: unknown
        try { command = JSON.parse(event.data.arguments)?.command } catch { /* 无效参数不是验证证据 */ }
        const declared = checks.some(check => check.kind === 'commandSucceeded' && check.command === command)
        phase = declared || isTaskCheckCommand(command)
          ? 'verifying' : 'executing'
      } else if (event.data.name === 'ui_test') phase = 'verifying'
      else if (['write', 'edit', 'delete'].includes(event.data.name)) phase = 'executing'
    }
    if (event.type === 'user/message') warnings.push('本轮收到补充要求，请核对原有验收条件是否仍然适用')
    if (event.type === 'todo/write') {
      // 逐项匹配，包括重名步骤。拒收丢失步骤的快照，续跑仍使用上一次完整计划。
      let matched = 0
      for (const item of event.data.todos) {
        if (task.data.todos[matched]?.text === item.text) matched++
      }
      if (matched !== task.data.todos.length) warnings.push('计划中有原定步骤被移除或改写')
      else todos = event.data.todos
    }
    if (event.type === 'task/evaluated') review = event.data
    if (event.type === 'turn/end') interrupted = event.data.reason !== 'completed'
  }
  const { automatic, deliverables, suggestions, budget, repairLimit } = task.data
  return {
    ...(!review && !interrupted ? { phase } : {}),
    ...(deliverables ? { deliverables } : {}),
    ...(task.data.protectedPaths?.length ? { protectedPaths: task.data.protectedPaths } : {}),
    ...(review?.regressions ? { regressions: review.regressions } : {}),
    ...(review?.uiChecks ? { uiChecks: review.uiChecks } : {}),
    ...(task.data.deliverablePlan ? { deliverablePlan: task.data.deliverablePlan } : {}),
    ...(suggestions ? { suggestions } : {}),
    ...(budget ? { budget } : {}),
    ...(repairLimit !== undefined ? { repairLimit } : {}),
    ...(review?.results ? { results: review.results } : {}),
    ...(review?.failure ? { failure: review.failure } : {}),
    ...(review?.usage ? { usage: review.usage } : {}),
    turn, goal, constraints, checks: review?.observedChecks ?? checks, repairOnce, todos, repairs,
    ...(automatic ? { automatic: true } : {}),
    status: interrupted ? 'interrupted' : review?.status ?? 'running',
    reasons: interrupted ? ['执行中断，请先核对上次工具结果'] : review?.reasons ?? [],
    changedPaths: review?.changedPaths ?? [],
    warnings: [...new Set([...(review?.warnings ?? []), ...warnings])],
  }
}
