import type { AgentLoopDeps } from '@lcode/agent-loop'
import { deriveTaskProgress, withoutRewoundTurns } from '@lcode/session'
import type { SessionEvent, SessionEventMap, TaskReview, TaskSpec, TodoItem, WorkerCheck } from '@lcode/session'
import { normalizePath } from '@lcode/util'
import { captureBaseline, checksFor, outside, verifyChecks } from './acceptance.ts'
import { automaticSpec, intent, observedTests, testOnly, isTestCall } from './intent.ts'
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
  for (const line of lines) {
    if (!line) continue
    if (line === '/repair') {
      repairOnce = true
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
  return { goal, constraints, todos, repairOnce, checks: checksFor({ checks }) }
}

/** 在消息末尾保留目标，即使用户首条消息已经被摘要遮蔽。 */
export function taskPrompt(events: readonly SessionEvent[], progress = deriveTaskProgress(events)): string {
  if (!progress || progress.status !== 'running') return ''
  const repair = events.findLast(e => e.type === 'task/repair' && e.data.turn === progress.turn)
  return [
    '当前任务目标：' + progress.goal,
    ...progress.constraints.map(rule => '约束：' + rule),
    ...(progress.automatic ? ['按用户原意执行，简单修改直接验证。复杂工作先用 todo_write 规划并在 tests 声明预期运行的测试命令，改动后运行项目已有的相关测试。不得自行提交、推送或发布。'] : []),
    '按步骤推进，用 todo_write 更新计划，保留用户原定步骤的文字和顺序。不得绕过权限、扩大修改范围或把未验证的工作说成已完成。',
    '验收条件：' + JSON.stringify(progress.checks),
    '如有 commandSucceeded，请在最后一次改动后通过 shell 在工作区根目录运行对应前台测试，必须遵守审批和用户限制。',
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
  const { goal, checks, repairOnce, originTurn, baseline } = task.data
  const constraints = note ? [...progress.constraints, note] : progress.constraints
  return { ...task.data, goal, checks, constraints, repairOnce, todos: progress.todos, originTurn, baseline }
}

export function createTaskPolicy(workspaceOf: (id: string) => string | undefined): Prepare {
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
    const denyWrite = ({ name }: { name: string }) => ['read', 'grep', 'glob', 'todo_write'].includes(name)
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
    const blockTask = (reason: string) => record({ status: 'blocked', reasons: [reason], warnings: [], changedPaths: [] })
    let spec: Start
    try {
      if (resuming || continuing || text.startsWith('/continue-task')) {
        spec = { ...resumeSpec(prior, explicit ? text.slice('/continue-task'.length).trim() : ''), turn }
      } else if (!explicit) {
        spec = { ...automaticSpec(goal), turn, originTurn: turn, baseline: [] }
      } else {
        const parsed = parseTask(text)
        spec = { ...parsed, turn, originTurn: turn, baseline: [...await captureBaseline(root, parsed.checks)] }
      }
    } catch (err) {
      session.append({ type: 'task/started', data: {
        goal: '', turn, originTurn: turn, checks: [], todos: [], constraints: [], baseline: [], repairOnce: false,
      } })
      blockTask((err as Error).message)
      return { stopBeforeStep: () => true, requestNextStep: async () => false }
    }
    if (!deferred) session.append({ type: 'task/started', data: spec })
    return {
      beforeTool(call) {
        if (deferred && ['edit', 'write', 'delete', 'todo_write'].includes(call.name) &&
            !session.events({ from: at }).some(e => e.type === 'task/started')) {
          session.append({ type: 'task/started', data: spec })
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
        const marker = session.events({ from: at }).find(e => e.type === 'task/repair')
        if (marker?.type !== 'task/repair' || nextStep <= marker.data.step + MAX_REPAIR_STEPS) return false
        blockTask('已达到本次修复的步骤上限，请检查进度后继续')
        return true
      },
      async requestNextStep(step) {
        const log = withoutRewoundTurns(session.events())
        const progress = deriveTaskProgress(log)
        if (!progress) return false
        const taskEvents = log.slice(log.findIndex(e => e.type === 'turn/start' && e.data.turn === spec.originTurn))
        const checks = spec.automatic ? observedTests(taskEvents) : spec.checks
        const tests = new Set(checks.flatMap(c => c.kind === 'commandSucceeded' ? [c.command] : []))
        const { artifacts, evidence } = collectArtifacts(taskEvents, tests)
        const { changedPaths } = artifacts
        const rejected = session.events({ from: at }).some(e => e.type === 'approval/decided' && e.data.result !== 'allowed-once')
        const verdict = await verifyChecks(root, checks, new Map(spec.baseline), evidence)
        if (signal.aborted) return false
        const warnings = [...progress.warnings]
        const reasons = [...verdict.reasons]
        let status: TaskReview['status'] = verdict.status
        if (spec.automatic && ((!changedPaths.length && !testOnly(spec.goal)) || evidence.unsafeRetry)) warnings.push('请核对实际改动和测试覆盖范围')
        if (progress.todos.some(todo => todo.status !== 'done')) warnings.push('计划中仍有未完成步骤')
        if (spec.checks.some(c => c.kind === 'changesWithin') && evidence.scopeUncertain) warnings.push('存在无法确认影响范围的工具')
        if (rejected) {
          status = 'blocked'
          reasons.push('审批未通过，停止自动修复')
        } else if (warnings.length && status === 'passed') status = 'unverified'
        record({ status, reasons, warnings, changedPaths, ...(spec.automatic ? { observedChecks: checks } : {}) })
        if (status !== 'failed' || !spec.repairOnce || progress.repairs > 0 || progress.warnings.length ||
            evidence.unsafeRetry || spec.checks.some(c => c.kind === 'changesWithin')) return false
        session.append({ type: 'task/repair', data: { turn, step, reasons } })
        return true
      },
    }
  }
}
