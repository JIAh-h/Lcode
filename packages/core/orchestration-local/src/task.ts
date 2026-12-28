import type { AgentLoopDeps } from '@lcode/agent-loop'
import { deriveTaskProgress, withoutRewoundTurns } from '@lcode/session'
import type { SessionEvent, SessionEventMap, TaskReview, TaskSpec, TodoItem, WorkerCheck } from '@lcode/session'
import { relative, resolve } from 'node:path'
import { expandHomePath, normalizePath } from '@lcode/util'
import { captureBaseline, checksFor, outside, verifyChecks } from './acceptance.ts'
import { automaticSpec, intent, observedTests, testOnly, isTestCall, isUiCheck } from './intent.ts'
import { budgetReason, discoverChecks, lastTaskLog, modulePlan, parseBudget, taskHistory, taskUsage } from './planning.ts'
import { changesUi, collectArtifacts, parseRecord } from './evidence.ts'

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
    ...(progress.protectedPaths?.length ? ['暂停期间文件发生变化或无法确认版本：' + JSON.stringify(progress.protectedPaths) +
      '。先 read 核对当前内容，保留已有改动，仅允许精确 edit。不得通过命令或插件覆盖。'] : []),
    ...(progress.deliverables ?? []).map((item, i) => {
      const link = progress.deliverablePlan?.[i]
      const order = link?.after === undefined ? '' : '，接在第 ' + (link.after + 1) + ' 项之后'
      const evidence = link?.check === undefined ? '需独立核实' : '对应验收条件 ' + (link.check + 1)
      return '交付项 ' + (i + 1) + order + '：' + item + '（' + evidence + '）'
    }),
    ...(progress.suggestions?.length ? ['可选项目检查（需先核对脚本、遵守权限和用户约束）：' + progress.suggestions.join('、'),
      '核实后优先原样运行匹配的检查命令，不要自行替换为包管理器别名或工作区内的同名脚本。'] : []),
    ...(progress.budget ? ['任务预算：' + JSON.stringify(progress.budget)] : []),
    ...progress.constraints.map(rule => '约束：' + rule),
    ...(progress.automatic ? [
      '按独立交付目标计步。同一目标下的定位、跨文件修改和验证算一步，直接执行，不逐个操作写清单。多个独立目标或已有计划才用 todo_write，合并状态变更，tests 只声明确定要运行的命令。',
      '核对项目脚本与现有修改。修复缺陷尽量先复现，覆盖正常和边界情况，允许时补回归测试。最后一次修改后重跑相关测试，检查遗漏和无关变更。不得自行提交、推送或发布。',
    ] : ['按步骤推进，用 todo_write 更新计划。']),
    '保留用户原定步骤的文字和顺序。不得绕过权限、扩大修改范围或把未验证的工作说成已完成。',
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

function localPath(root: string, path: string) {
  return normalizePath(relative(root, resolve(root, expandHomePath(path))))
}

function wasRead(root: string, name: string, reads: Set<string>) {
  return [...reads].some(path => relative(resolve(root, expandHomePath(path)), resolve(root, name)) === '')
}

/** 续跑只比较任务已知文件。已写入的路径用最后一次写后摘要，未动的目标仍用任务开始时摘要。 */
async function resumeConflicts(root: string, spec: Start, history: readonly SessionEvent[]) {
  const expected = new Map(spec.baseline)
  // 旧记录、超大文件及中断的写入可能没有写后摘要。缺证据时也要求先读取。
  for (const path of collectArtifacts(history).artifacts.changedPaths) {
    const name = localPath(root, path)
    if (!outside(name)) expected.set(name, 'unknown')
  }
  for (const event of history) {
    if (event.type !== 'checkpoint/change') continue
    const name = localPath(root, event.data.path)
    if (!outside(name)) expected.set(name, event.data.after)
  }
  const current = await captureBaseline(root, [...expected.keys()].map(path => ({ kind: 'fileChanged', path })))
  return [...expected.keys()].filter(name => current.get(name) !== expected.get(name))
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
        if (root && trusted(root)) {
          const protectedPaths = await resumeConflicts(root, spec, taskHistory(prior, spec.originTurn))
          spec = { ...spec, protectedPaths }
        }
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
        const targets = spec.checks.flatMap(c => c.kind === 'fileChanged' ? [c.path] : [])
        const modules = await modulePlan(root, targets)
        spec = { ...spec, suggestions: [...modules.suggestions, ...await discoverChecks(root)] }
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
        // 同一任务中，取消或超时的外部操作可能已经生效。续跑也要从原始日志恢复这条约束。
        if (denyWrite(call) && taskHistory(withoutRewoundTurns(session.events()), spec.originTurn).some(event =>
          event.type === 'tool/result' && (event.data.meta as { uncertain?: boolean } | undefined)?.uncertain === true)) {
          return '上次操作的副作用尚未核实，本任务只能只读检查。请核实后另行明确发起操作。'
        }
        if (root && spec.protectedPaths?.length && ['write', 'edit', 'delete'].includes(call.name)) {
          const args = parseRecord(call.arguments)
          if (typeof args.path === 'string') {
            const target = resolve(root, expandHomePath(args.path))
            const conflict = spec.protectedPaths.find(name => relative(resolve(root, name), target) === '')
            if (conflict && (call.name !== 'edit' || args.replaceAll ||
                !wasRead(root, conflict, collectArtifacts(session.events({ from: at })).evidence.reads))) {
              return '文件在暂停期间已变化，请先 read 核对当前版本，仅能用 edit 精确修改并保留其他改动。'
            }
          }
        }
        if (deferred && ['edit', 'write', 'delete', 'todo_write', 'ui_test'].includes(call.name) &&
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
        // 自动探索遇到缺失的 npm 时，只有确实执行过相同的无钩子脚本才可消除该诊断。
        // 用户声明的命令始终保留。显式任务、项目脚本变化和未信任目录均不作替代。
        if (spec.automatic && root && trusted(root) && evidence.directTestAfterMissingNpm &&
            evidence.commands.get('node --test') === 'passed' && spec.suggestions?.includes('node --test') &&
            !/\bnpm\b/i.test(spec.goal) && !changedPaths.some(p => /(?:^|[\\/])package\.json$/i.test(p)) &&
            (await discoverChecks(root)).includes('node --test')) {
          const index = checks.findIndex((c, i) => i >= spec.checks.length && c.kind === 'commandSucceeded' && c.command === 'npm test')
          if (index >= 0) checks.splice(index, 1)
        }
        const modules = spec.automatic && root && trusted(root)
          ? await modulePlan(root, changedPaths, [...evidence.commands.keys()].filter(cmd => tests.has(cmd)), evidence.suites)
          : undefined
        const rejected = session.events({ from: at }).some(e => e.type === 'approval/decided' && e.data.result !== 'allowed-once')
        const baseline = new Map(spec.baseline)
        const results = []
        for (const check of checks) {
          if (signal.aborted) return false
          results.push(await verifyChecks(root, [check], baseline, evidence))
        }
        if (signal.aborted) return false
        const warnings = [...progress.warnings, ...(modules?.warnings ?? [])]
        if (root && spec.protectedPaths?.length) {
          const { reads } = collectArtifacts(session.events({ from: at })).evidence
          const pending = spec.protectedPaths.filter(name => !wasRead(root, name, reads))
          if (pending.length) warnings.push('暂停期间的文件变化尚未核对：' + pending.join('、'))
        }
        const reasons = results.flatMap((r, i) => r.reasons.map(reason => reason.replace(/^第 1 项/, '第 ' + (i + 1) + ' 项')))
        const uiChecks = evidence.screens.map(p => ({
          target: p.target + (p.mobile ? ' · 窄屏' : ''), status: p.status,
          assertions: p.entries.filter(e => e.op === 'assert').map(e => e.target),
        }))
        const uiOnly = isUiCheck(spec.goal)
        const needUi = uiOnly || evidence.uiAttempted || /ui_test|(?:使用|用|打开)(?:浏览器|桌面应用).{0,32}(?:验证|验收|测试|检查)|(?:验证|测试|验收)(?:页面|网页|界面|桌面应用)/i.test(spec.goal)
        const uiPassed = uiChecks.some(p => p.status === 'passed')
        const uiFailed = uiChecks.some(p => p.status === 'failed')
        if (uiFailed) reasons.push('实际界面未达到预期')
        if (needUi && !uiPassed && !uiFailed) reasons.push('缺少当前版本的界面断言，请操作后重新验证')
        if (uiPassed) {
          const passed = evidence.screens.filter(p => p.status === 'passed')
          const expected = [...spec.goal.matchAll(/(?:出现|显示|看到|可见)\s*[「“"]([^」”"\n]+)[」”"]/g)].map(m => m[1]!)
          const targets = spec.goal.match(/https?:\/\/[\w.:-]+(?:\/[\w./%-]*)?|[\w./\\-]+\.exe\b/gi) ?? []
          const narrow = /手机|移动端|窄屏/.test(spec.goal)
          const wide = /桌面视口|桌面端|宽屏/.test(spec.goal)
          for (const target of targets.length ? targets : ['']) {
            const candidates = passed.filter(p => !target || p.target === target || p.target === target + '/' ||
              (target.endsWith('.exe') && p.target === normalizePath(target)))
            if (!candidates.length) reasons.push('尚未验证指定目标：' + target)
            for (const mobile of narrow && wide ? [true, false] : [narrow ? true : wide ? false : undefined]) {
              const screens = candidates.filter(p => mobile === undefined || p.mobile === mobile)
              if (candidates.length && !screens.length) reasons.push('尚未验证指定视口：' + (mobile ? '窄屏' : '宽屏'))
              for (const label of expected) {
                if (!screens.some(p => {
                  const lastChange = p.entries.findLastIndex(changesUi)
                  return p.entries.slice(lastChange + 1).some(e => e.op === 'assert' && e.target === label)
                })) reasons.push('尚未验证界面内容：' + label)
              }
            }
          }
          if (evidence.screens.some(p => p.status === 'unverified' && p.entries.some(changesUi))) reasons.push('操作后尚未重新断言')
        }
        if (!checks.length && !uiPassed && !needUi) reasons.push('未指定可自动验证的条件')
        let status: TaskReview['status'] = uiFailed || results.some(r => r.status === 'failed') ? 'failed' : reasons.length ? 'unverified' : 'passed'
        const usage = taskUsage(taskEvents, spec.budget)
        const exhausted = spec.budget && budgetReason(usage, spec.budget)
        const missing = [...tests].filter(command => !evidence.commands.has(command))
        if (spec.automatic && !tests.size && !(uiOnly && uiPassed)) warnings.push('没有可核实的测试结果')
        if (modules?.missing.size) {
          const paths = [...modules.missing.keys()].slice(0, 5).map(dir => {
            const chain = [dir]
            while (modules.via.has(dir)) {
              dir = modules.via.get(dir)!
              chain.unshift(dir)
            }
            return chain.join(' → ')
          })
          warnings.push('缺少 ' + modules.missing.size + ' 个模块的检查证据')
          reasons.push('缺少模块检查：' + paths.join('、'), '核对脚本后可运行 ' + modules.suggestions.slice(0, 8).join('、'))
        }
        if (spec.automatic && spec.deliverables && spec.deliverables.length > 1) {
          const pending = spec.deliverables.filter((_, i) => spec.deliverablePlan?.[i]?.check === undefined)
          if (pending.length) {
            warnings.push('部分交付项缺少独立检查，请逐项核对')
            reasons.push('待独立核实：' + pending.join('、'))
          }
        }
        if (spec.automatic && ((!changedPaths.length && !testOnly(spec.goal) && !uiOnly) || evidence.requiresReview)) warnings.push('请核对实际改动和测试覆盖范围')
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
        const verifyMissing = spec.automatic && !uiOnly && (modules?.missing.size || !tests.size && !!spec.suggestions?.length)
          && !spec.checks.some(c => c.kind === 'commandSucceeded')
          && /测试|验证|检查|verify|test/i.test(spec.goal) && !/不要|禁止|不运行|跳过|只(?:能|允许)?(?:跑|运行|执行|验证|检查)|仅限|仅(?:跑|运行|执行)|\bonly\b/i.test(spec.goal)
        if (verifyMissing) reasons.push('请核对项目脚本，执行用户要求的验证并记录结果')
        const failure = exhausted ? 'budget' : rejected ? 'approval' : evidence.unsafeRetry ? 'unsafe'
          : stalled ? 'stalled' : missing.length || verifyMissing ? 'missing' : status === 'failed' ? 'failed' : 'review'
        if (status !== 'passed' && stalled) warnings.push('检查失败原因和变更范围未变化，停止重复修复')
        record({ status, reasons, warnings, changedPaths, observedChecks: checks, results, usage,
          ...(uiChecks.length ? { uiChecks } : {}),
          ...(evidence.regressions.length ? { regressions: evidence.regressions } : {}),
          ...(status === 'passed' ? {} : { failure }) })
        const limit = spec.repairLimit ?? (spec.repairOnce ? 1 : 0)
        if ((status !== 'failed' && !(status === 'unverified' && verifyMissing)) || progress.repairs >= limit || progress.warnings.length ||
            stalled || evidence.unsafeRetry || needUi || spec.checks.some(c => c.kind === 'changesWithin') ||
            taskEvents.some(e => e.type === 'tool/call' && e.data.name === 'plugin_call')) return false
        if (spec.automatic && (!changedPaths.length || (!tests.size && !verifyMissing) || !root || !trusted(root))) return false
        session.append({ type: 'task/repair', data: { turn, step, reasons } })
        return true
      },
    }
  }
}
