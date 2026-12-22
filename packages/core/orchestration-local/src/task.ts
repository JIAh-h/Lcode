import type { AgentLoopDeps } from '@lcode/agent-loop'
import { deriveTaskProgress, withoutRewoundTurns } from '@lcode/session'
import type { SessionEvent, SessionEventMap, TaskReview, TaskSpec, TodoItem, WorkerCheck } from '@lcode/session'
import { normalizePath } from '@lcode/util'
import { captureBaseline, checksFor, outside, verifyChecks } from './acceptance.ts'
import { automaticSpec, intent, observedTests, testOnly, isTestCall } from './intent.ts'
import { budgetReason, discoverChecks, lastTaskLog, parseBudget, taskHistory, taskUsage } from './planning.ts'
import { collectArtifacts } from './evidence.ts'

type Start = SessionEventMap['task/started']
type Prepare = NonNullable<AgentLoopDeps['prepareTurn']>
const MAX_REPAIR_STEPS = 6

/** 只解析用户显式提交的任务文本。约束和测试命令不授予工具权限。 */
export function parseTask(text: string): TaskSpec {
  const [header, ...lines] = text.split(/\r?\n/).map(s => s.trim())
  const goal = header!.slice('/task'.length).trim()
  if (!goal || text.length > 8192) throw new Error('请在 /task 后填写目标，任务定义最多 8192 个字符')
  const constraints: string[] = []
  const todos: TodoItem[] = []
  const checks: WorkerCheck[] = []
  let repairOnce = false
  let repairLimit: number | undefined
  let budget: TaskSpec['budget']
  for (const line of lines) {
    if (!line) continue
    if (/^\/repair(?:\s|$)/.test(line)) {
      if (repairOnce || !/^\/repair(?:\s+[1-3])?$/.test(line)) throw new Error('/repair 可指定 1 到 3 次，最多声明一次')
      repairOnce = true
      if (line !== '/repair') repairLimit = Number(line.split(/\s+/)[1])
      continue
    }
    if (line.startsWith('/budget ')) {
      if (budget) throw new Error('任务预算只能声明一次')
      budget = parseBudget(line.slice(8))
      continue
    }
    if (!line.startsWith('/')) {
      constraints.push(line)
      continue
    }
    const key = line.split(/\s/, 1)[0]!
    const value = line.slice(key.length).trim()
    if (!value) throw new Error('任务条件缺少参数')
    switch (key) {
      case '/require': constraints.push(value); break
      case '/step': todos.push({ id: 'todo-' + (todos.length + 1), text: value, status: 'pending' }); break
      case '/exists': checks.push({ kind: 'fileExists', path: value }); break
      case '/changed': checks.push({ kind: 'fileChanged', path: value }); break
      case '/within': checks.push({ kind: 'changesWithin', path: value }); break
      case '/test': checks.push({ kind: 'commandSucceeded', command: value }); break
      case '/contains': {
        const pos = value.indexOf('|')
        if (pos < 1) throw new Error('/contains 需要 文件路径 | 文本')
        checks.push({ kind: 'fileContains', path: value.slice(0, pos).trim(), text: value.slice(pos + 1).trim() })
        break
      }
      default: throw new Error('未知任务指令，请检查以 / 开头的行')
    }
  }
  if (todos.length > 50) throw new Error('任务计划最多 50 个步骤')
  if (checks.some(c => c.kind !== 'commandSucceeded' && outside(normalizePath(c.path)))) {
    throw new Error('验收路径须为工作区内的相对路径')
  }
  return { goal, constraints, todos, repairOnce, checks: checksFor({ checks }),
    ...(repairLimit ? { repairLimit } : {}), ...(budget ? { budget } : {}) }
}

/** 在消息末尾保留目标，即使用户首条消息已经被摘要遮蔽。 */
export function taskPrompt(events: readonly SessionEvent[], progress = deriveTaskProgress(events)): string {
  if (!progress || progress.status !== 'running') return ''
  const repair = events.findLast(e => e.type === 'task/repair' && e.data.turn === progress.turn)
  return [
    '当前任务目标：' + progress.goal,
    ...(progress.deliverables ?? []).map(item => '交付项：' + item),
    ...(progress.suggestions?.length ? ['可选项目检查（需先核对脚本、遵守权限和用户约束）：' + progress.suggestions.join('、')] : []),
    ...(progress.budget ? ['任务预算：' + JSON.stringify(progress.budget)] : []),
    ...progress.constraints.map(rule => '约束：' + rule),
    ...(progress.automatic ? ['按用户原意执行，简单修改直接验证。复杂工作先用 todo_write 规划并在 tests 声明预期运行的测试命令，改动后运行项目已有的相关测试。不得自行提交、推送或发布。'] : []),
    '按步骤推进，用 todo_write 更新计划，保留用户原定步骤的文字和顺序。不得绕过权限、扩大修改范围或把未验证的工作说成已完成。',
    '验收条件：' + JSON.stringify(progress.checks),
    '如有 commandSucceeded，请在最后一次改动后通过 shell 或已启用的项目检查插件在工作区根目录运行对应前台测试，必须遵守审批和用户限制。按项目约定验收时可先用 plugin_search 查找可用动作。',
    ...progress.warnings,
    ...(repair?.type === 'task/repair'
      ? ['上次未通过：' + repair.data.reasons.join('，'), '只修正未通过的部分，核对已有改动，重新验证。不要重复有副作用的外部操作。']
      : []),
  ].join('\n')
}

function resumeSpec(events: readonly SessionEvent[], note: string): Omit<Start, 'turn'> {
  const progress = deriveTaskProgress(events)
  const task = events.findLast(e => e.type === 'task/started')
  if (!progress || !task || task.type !== 'task/started' || progress.status === 'passed' || !task.data.goal) {
    throw new Error('没有可继续的未完成任务，请用 /task 新建任务')
  }
  const { goal, repairOnce, originTurn, baseline } = task.data
  const checks = progress.checks
  const constraints = note ? [...progress.constraints, note] : progress.constraints
  return { ...task.data, goal, checks, constraints, repairOnce, todos: progress.todos, originTurn, baseline }
}

export function createTaskPolicy(
  workspaceOf: (id: string) => string | undefined,
  trusted: (root: string) => boolean = () => false,
): Prepare {
  return async ({ session, turn, sessionId, role, resumedFrom, signal }) => {
    if (role !== 'normal') return undefined
    const events = session.events()
    const at = events.findLastIndex(e => e.type === 'turn/start')
    const message = events.slice(at).find(e => e.type === 'user/message')
    const content = message?.type === 'user/message' ? message.data.content : ''
    const block = typeof content === 'string' ? undefined : content.find(b => b.type === 'text')
    const text = (typeof content === 'string' ? content : block?.text ?? '').trim()
    const resuming = resumedFrom !== undefined
    const explicit = /^\/(?:task|continue-task)(?:\s|$)/.test(text)
    const mode = intent(text)
    const denyWrite = ({ name }: { name: string }) => ['read', 'grep', 'glob', 'todo_write', 'plugin_search', 'plugin_query'].includes(name)
      ? undefined : '本轮仅允许只读分析，请等待用户明确要求执行。'
    const readOnly = { beforeTool: denyWrite, stopBeforeStep: () => false, requestNextStep: async () => false }
    if (!resuming && !explicit && (mode === 'read' || mode === 'consult')) return readOnly
    if (!resuming && !text) return undefined
    if (mode === 'chat') return readOnly
    const deferred = !explicit && !resuming && mode === 'other'
    const prior = withoutRewoundTurns(events.slice(0, at))
    const previous = deriveTaskProgress(prior)
    if (resuming && previous?.turn !== resumedFrom) {
      const last = prior.findLast(e => e.type === 'user/message')
      if (last?.type !== 'user/message') return readOnly
      const original = last.data.content
      const originalText = typeof original === 'string' ? original : original.find(b => b.type === 'text')?.text ?? ''
      return intent(originalText) === 'other' ? undefined : readOnly
    }
    const follow = !explicit && (mode === 'continue' || mode === 'confirm')
    const continuing = follow && previous && previous.status !== 'passed' && previous.goal
    let goal = text
    if (follow && !continuing) {
      const last = prior.findLast(e => e.type === 'user/message')
      if (previous || !last || last.type !== 'user/message') return readOnly
      const original = last.data.content
      goal = typeof original === 'string' ? original : original.find(b => b.type === 'text')?.text ?? ''
      if (intent(goal) === 'read' || mode !== 'confirm' || !/方案|计划|plan/i.test(goal) || /提交|推送|发布|部署|删除|commit|push|release|deploy/i.test(goal)) return readOnly
    }
    const root = workspaceOf(sessionId)
    const record = (review: Omit<TaskReview, 'turn'>) => session.append({ type: 'task/evaluated', data: { ...review, turn } })
    let spec: Start
    const blockTask = (reason: string, failure?: TaskReview['failure']) => {
      const current = session.events()
      const history = taskHistory(withoutRewoundTurns(current), spec?.originTurn ?? turn)
      record({ status: 'blocked', reasons: [reason], warnings: [], changedPaths: collectArtifacts(history).artifacts.changedPaths,
        usage: taskUsage(history, spec?.budget), ...(failure ? { failure } : {}) })
    }
    try {
      if (resuming || continuing || text.startsWith('/continue-task')) {
        spec = { ...resumeSpec(text.startsWith('/continue-task') ? lastTaskLog(prior) : prior, explicit ? text.slice('/continue-task'.length).trim() : ''), turn }
      } else if (!explicit) {
        const parsed = automaticSpec(goal)
        const checks = checksFor({ checks: parsed.checks })
        const baseline = root && trusted(root) ? [...await captureBaseline(root, checks)] : []
        spec = { ...parsed, checks, turn, originTurn: turn, baseline,
          repairOnce: parsed.repairOnce && !deferred && !!root && trusted(root) }
      } else {
        const parsed = parseTask(text)
        spec = { ...parsed, turn, originTurn: turn, baseline: [...await captureBaseline(root, parsed.checks)] }
      }
      if (!deferred && root && trusted(root) && !resuming && spec.originTurn === turn && !spec.checks.some(c => c.kind === 'commandSucceeded')) {
        spec = { ...spec, suggestions: await discoverChecks(root) }
      }
    } catch (err) {
      session.append({ type: 'task/started', data: {
        goal: '', turn, originTurn: turn, checks: [], todos: [], constraints: [], baseline: [], repairOnce: false,
      } })
      blockTask((err as Error).message)
      return { stopBeforeStep: () => true, requestNextStep: async () => false }
    }
    const overBudget = () => spec.budget
      ? budgetReason(taskUsage(taskHistory(withoutRewoundTurns(session.events()), spec.originTurn), spec.budget), spec.budget)
      : undefined
    if (!deferred) session.append({ type: 'task/started', data: spec })
    return {
      beforeTool(call) {
        const reason = overBudget()
        if (reason) return reason
        if (deferred && ['edit', 'write', 'delete', 'todo_write'].includes(call.name) &&
            !session.events({ from: at }).some(e => e.type === 'task/started')) {
          session.append({ type: 'task/started', data: spec })
        }
        if (spec.automatic && session.events({ from: at }).some(e => e.type === 'task/repair')) {
          if (call.name === 'shell' && !isTestCall(call.arguments)) return '自动修复阶段只允许执行测试命令'
          if (!['shell', 'read', 'grep', 'glob', 'edit', 'write', 'todo_write'].includes(call.name)) return '自动修复阶段禁止扩大操作范围'
        }
        if (spec.automatic && testOnly(spec.goal) && (call.name !== 'shell' || !isTestCall(call.arguments))) return denyWrite(call)
        const limited = intent(spec.goal) === 'read' || spec.constraints.some(c => intent(c) === 'read') || session.events({ from: at }).some(e => {
          if (e.type !== 'user/message') return false
          const value = e.data.content
          return typeof value === 'string' ? intent(value) === 'read'
            : value.some(b => b.type === 'text' && intent(b.text) === 'read')
        })
        return limited ? denyWrite(call) : undefined
      },
      stopBeforeStep(nextStep) {
        const reason = overBudget()
        if (reason) {
          blockTask(reason, 'budget')
          return true
        }
        const marker = session.events({ from: at }).findLast(e => e.type === 'task/repair')
        if (marker?.type !== 'task/repair' || nextStep <= marker.data.step + MAX_REPAIR_STEPS) return false
        blockTask('已达到本次修复的步骤上限，请检查进度后继续', 'budget')
        return true
      },
      async requestNextStep(step) {
        const log = withoutRewoundTurns(session.events())
        const progress = deriveTaskProgress(log)
        if (!progress) return false
        const taskEvents = taskHistory(log, spec.originTurn)
        const checks = [...spec.checks]
        for (const item of observedTests(taskEvents, root)) {
          if (!checks.some(c => c.kind === 'commandSucceeded' && c.command === item.command)) checks.push(item)
        }
        const tests = new Set(checks.flatMap(c => c.kind === 'commandSucceeded' ? [c.command] : []))
        const { artifacts, evidence } = collectArtifacts(taskEvents, tests, root)
        const { changedPaths } = artifacts
        const rejected = session.events({ from: at }).some(e => e.type === 'approval/decided' && e.data.result !== 'allowed-once')
        const baseline = new Map(spec.baseline)
        const results = []
        for (const check of checks) {
          if (signal.aborted) return false
          results.push(await verifyChecks(root, [check], baseline, evidence))
        }
        if (signal.aborted) return false
        const warnings = [...progress.warnings]
        const reasons = results.flatMap((r, i) => r.reasons.map(reason => reason.replace(/^第 1 项/, '第 ' + (i + 1) + ' 项')))
        if (!checks.length) reasons.push('未指定可自动验证的条件')
        let status: TaskReview['status'] = results.some(r => r.status === 'failed') ? 'failed' : reasons.length ? 'unverified' : 'passed'
        const usage = taskUsage(taskEvents, spec.budget)
        const exhausted = spec.budget && budgetReason(usage, spec.budget)
        const missing = [...tests].filter(command => !evidence.commands.has(command))
        if (spec.automatic && !tests.size) warnings.push('没有可核实的测试结果')
        if (spec.automatic && (spec.deliverables?.length ?? 0) > 1 && spec.checks.length < spec.deliverables!.length) {
          warnings.push('部分交付项缺少独立检查，请逐项核对')
        }
        if (spec.automatic && ((!changedPaths.length && !testOnly(spec.goal)) || evidence.unsafeRetry)) warnings.push('请核对实际改动和测试覆盖范围')
        if (progress.todos.some(todo => todo.status !== 'done')) warnings.push('计划中仍有未完成步骤')
        if (spec.checks.some(c => c.kind === 'changesWithin') && evidence.scopeUncertain) warnings.push('存在无法确认影响范围的工具')
        if (exhausted) {
          status = 'blocked'
          reasons.push(exhausted)
        } else if (rejected) {
          status = 'blocked'
          reasons.push('审批未通过，停止自动修复')
        } else if (warnings.length && status === 'passed') status = 'unverified'
        const priorReview = taskEvents.findLast(e => e.type === 'task/evaluated')
        const stalled = status !== 'passed' && progress.repairs > 0 && priorReview?.type === 'task/evaluated'
          && JSON.stringify(priorReview.data.reasons) === JSON.stringify(reasons)
          && JSON.stringify(priorReview.data.changedPaths) === JSON.stringify(changedPaths)
        const verifyMissing = spec.automatic && !tests.size && !!spec.suggestions?.length
          && /测试|验证|检查|verify|test/i.test(spec.goal) && !/不要|禁止|不运行|跳过/.test(spec.goal)
        if (verifyMissing) reasons.push('请核对项目脚本，执行用户要求的验证并记录结果')
        const failure = exhausted ? 'budget' : rejected ? 'approval' : evidence.unsafeRetry ? 'unsafe'
          : stalled ? 'stalled' : missing.length || verifyMissing ? 'missing' : status === 'failed' ? 'failed' : 'review'
        if (status !== 'passed' && stalled) warnings.push('检查失败原因和变更范围未变化，停止重复修复')
        record({ status, reasons, warnings, changedPaths, observedChecks: checks, results, usage,
          ...(status === 'passed' ? {} : { failure }) })
        const limit = spec.repairLimit ?? (spec.repairOnce ? 1 : 0)
        if ((status !== 'failed' && !(status === 'unverified' && verifyMissing)) || progress.repairs >= limit || progress.warnings.length ||
            stalled || evidence.unsafeRetry || spec.checks.some(c => c.kind === 'changesWithin') ||
            taskEvents.some(e => e.type === 'tool/call' && e.data.name === 'plugin_call')) return false
        if (spec.automatic && (!changedPaths.length || (!tests.size && !verifyMissing) || !root || !trusted(root))) return false
        session.append({ type: 'task/repair', data: { turn, step, reasons } })
        return true
      },
    }
  }
}
