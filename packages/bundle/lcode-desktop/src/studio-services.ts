import { parseGitStatusZ } from './git-status.ts'
import { statSync } from 'node:fs'
import { open, realpath } from 'node:fs/promises'
import { isAbsolute, relative, resolve } from 'node:path'
import { normalizePath } from '@lcode/util'
import { buildRequestBody } from '@lcode/agent-loop'
import { shellArgvFor } from '@lcode/tool-shell'
import { listSessionFiles, loadLog } from '@lcode/session-persistence-jsonl'
import { checkReport } from '@lcode/orchestration-local'
import type { SessionEvent } from '@lcode/session'
import type { StudioEffect, UsageRow } from '@lcode/plugin-host'
import type { AgentRuntime } from './agent-runtime.ts'
import type { ApprovalService } from '@lcode/approval'
import type { StudioHost } from '@lcode/plugin-host'
import { studioTools } from '@lcode/tool-plugin'
import { createUiRunner, type DriverSet, type UiProof } from '@lcode/tool-ui'

// 只复用当日未变更文件的汇总，日志仍是唯一数据源。文件被移动、删除或跨日后淘汰。
const dailyRows = new Map<string, { stamp: string; rows: UsageRow[] }>()
function usageRow(totals: Map<string, UsageRow>, model: string) {
  if (!totals.has(model)) totals.set(model, { model, input: 0, output: 0, cached: 0, missing: 0 })
  return totals.get(model)!
}

/** 唯一数据源为会话日志。跨会话只提供当日本地日期的模型用量汇总。 */
export function dailyUsage(home: string, now = new Date()): UsageRow[] {
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  const totals = new Map<string, UsageRow>()
  const end = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime()
  const seen = new Set<string>()
  for (const { file } of listSessionFiles(home)) {
    try {
      const st = statSync(file)
      if (st.mtimeMs < start) continue
      seen.add(file)
      const stamp = [start, st.ino, st.size, st.mtimeMs, st.ctimeMs].join('/')
      let cached = dailyRows.get(file)
      if (cached?.stamp !== stamp) {
        const part = new Map<string, UsageRow>()
        let model = '未知模型'
        for (const event of loadLog(file).events as unknown as SessionEvent[]) {
          if (event.type === 'request/header') model = event.data.header.provider + '/' + event.data.header.model
          if (event.time < start || event.time >= end || event.type !== 'assistant/message') continue
          const r = usageRow(part, model)
          const u = event.data.usage
          if (!u) { r.missing++; continue }
          r.input += u.input
          r.output += u.output
          r.cached += u.cacheRead ?? 0
        }
        cached = { stamp, rows: [...part.values()] }
        dailyRows.set(file, cached)
      }
      for (const row of cached.rows) {
        const r = usageRow(totals, row.model)
        r.input += row.input
        r.output += row.output
        r.cached += row.cached
        r.missing += row.missing
      }
    } catch { usageRow(totals, '未能统计的日志').missing++ }
  }
  for (const file of dailyRows.keys()) if (!seen.has(file)) dailyRows.delete(file)
  return [...totals.values()]
}

export interface StudioApproval {
  approve(operation: string, target: string): Promise<boolean>
  notify(text: string): void
}

type StudioRuntime = Pick<AgentRuntime, 'ctx' | 'sessions'>

declare module '@lcode/context' {
  interface Services {
    uiRunner: Pick<ReturnType<typeof createUiRunner>, 'run'>
  }
}

export function registerUiTools(rt: StudioRuntime, drivers: DriverSet, approval?: ApprovalService) {
  const ui = createUiRunner({
    drivers,
    access(sessionId) {
      const root = rt.sessions.workspaceOf(sessionId)
      const preset = rt.ctx.get('permissionPresets').get()
      const trusted = root && rt.ctx.get('workspaceTrust').list().find(w => w.path === resolve(root))
      if (!root || !trusted || preset === '只读' || rt.ctx.get('planMode').isActive(sessionId) ||
          rt.ctx.get('sessionRoles').roleOf(sessionId) !== 'normal') throw Error('界面测试需要可信工作区、普通会话及执行权限')
      return { root, full: preset === '完全访问', trustedAt: trusted.trustedAt }
    },
    async approve({ sessionId, callId, signal, source }, summary) {
      const decision = await approval?.ask({
        callId, action: { tool: source ? 'plugin_call' : 'ui_test', summary },
        basis: { source: 'guard', reason: '仅批准当前测试实例及所列操作' }, impact: {},
      }, { session: rt.sessions.sessionServiceFor(sessionId), signal })
      return decision === 'allowed-once'
    },
  })
  const unregister = rt.ctx.get('tools').register(ui.tool)
  const remove = rt.ctx.set('uiRunner', { run: ui.run })
  return () => { ui.dispose(); remove(); unregister() }
}

export function registerStudioTools(rt: StudioRuntime, host: StudioHost, home: string, approval?: ApprovalService) {
  const tools = studioTools({
    list: () => host.actions(),
    async run(request) {
      const { id, version, name, sessionId, mode, input, signal, callId } = request
      const session = rt.sessions.sessionServiceFor(sessionId)
      const root = rt.sessions.workspaceOf(sessionId)
      const assertAllowed = () => {
        signal.throwIfAborted()
        if (rt.ctx.get('sessionRoles').roleOf(sessionId) !== 'normal') throw Error('仅普通会话可使用插件动作')
        if (mode === 'check' && (!root || rt.sessions.workspaceOf(sessionId) !== root ||
          !rt.ctx.get('workspaceTrust').isTrusted(root) || rt.ctx.get('planMode').isActive(sessionId) ||
          rt.ctx.get('permissionPresets').get() === '只读')) throw Error('项目检查需要可信工作区及执行权限')
      }
      assertAllowed()
      const ask = async (summary: string, abort: AbortSignal) => {
        const decision = await approval?.ask({
          callId, action: { tool: mode === 'query' ? 'plugin_query' : 'plugin_call', summary: `${id}@${version} · ${name}\n${summary}` },
          basis: { source: 'guard', reason: '插件动作逐次授权，返回内容将交给当前模型' }, impact: {},
        }, { session, signal: abort })
        assertAllowed()
        if (decision !== 'allowed-once') throw Error('插件操作未获授权')
      }
      const usage = host.list().find(p => p.id === id && p.version === version)?.grants.includes('usage')
      await ask('运行插件并将结果交给模型' + (usage ? '，包含本机今日各模型用量汇总' : '') + (input ? '\n输入：' + input : ''), signal)
      const checks: { command: string; exitCode: number; root: string; report: ReturnType<typeof checkReport> }[] = []
      const uiProofs: UiProof[] = []
      const text = await host.invoke({ id, version }, mode, name, input, usage ? dailyUsage(home) : [], async (effect, abort, path, execution) => {
        assertAllowed()
        if (effect.op === 'ui') {
          if (!rt.ctx.has('uiRunner')) throw Error('界面验证未启用，请检查桌面端的内置能力设置')
          if (mode !== 'check' || path.length !== 1 || uiProofs.length || checks.length) throw Error('仅允许在顶层检查动作中执行一份独立界面计划')
          const ui = rt.ctx.get('uiRunner')
          const run = (child: AbortSignal) => ui.run(JSON.parse(effect.value), { sessionId, callId,
            signal: AbortSignal.any([abort, child]), source: path[0]! })
          const result = execution ? await execution.child('ui_test', 'external', c => run(c.signal)) : await run(signal)
          uiProofs.push(result.proof)
          return { status: result.proof.status, items: result.untrustedPage, issues: result.issues }
        }
        if (uiProofs.length && effect.op === 'check') throw Error('请将命令检查与界面计划分开执行')
        if (effect.op !== 'check' && effect.op !== 'read' && effect.op !== 'git') throw Error('不支持的项目操作')
        const run = (signal: AbortSignal) => studioEffect(rt, sessionId, effect, signal, {
          approve: async (op, target) => { await ask(path.join(' → ') + '\n' + op + ' · ' + target, signal); return true },
          notify: () => { throw Error('不支持通知') },
        }, check => checks.push(check))
        const result = execution
          ? await execution.child(path.at(-1) + '/' + effect.op, effect.op === 'check' ? 'check' : 'read', child => run(AbortSignal.any([child.signal, abort])))
          : await run(abort)
        assertAllowed()
        return result
      }, signal, request.execution)
      return { text, checks, ...(uiProofs.length ? { uiProofs } : {}) }
    },
  })
  const unregister = tools.map(tool => rt.ctx.get('tools').register(tool))
  return () => { for (const stop of unregister) stop() }
}

/** 桌面按钮和对话动作复用逐项授权与真实执行。 */
export async function studioEffect(rt: StudioRuntime, sessionId: string, effect: Exclude<StudioEffect, { op: 'save' }>,
  signal: AbortSignal, ui: StudioApproval,
  record?: (check: { root: string; command: string; exitCode: number; report: ReturnType<typeof checkReport> }) => void) {
  const { op, value } = effect
  if (op === 'ui') throw Error('界面计划仅允许通过已授权的会话检查动作执行')
  const ctx = rt.ctx
  const ask = async (target: string) => {
    signal.throwIfAborted()
    if (!(await ui.approve(op, target))) throw Error('已拒绝本次插件操作')
    signal.throwIfAborted()
  }
  if (op === 'notify') { ui.notify(value.slice(0, 256)); return true }
  if (op === 'fetch') {
    if (!ctx.has('web')) throw Error('当前环境未开启网页访问能力')
    await ask(value)
    signal = AbortSignal.any([signal, AbortSignal.timeout(30000)])
    const result = await ctx.get('web').fetch({ url: value, maxBytes: 32768, signal,
      redirectPolicy: { allowedHosts: [new URL(value).hostname] } })
    return { status: result.status, text: result.text }
  }
  if (op === 'model') {
    const selection = ctx.get('agentDefaultModel').get()
    if (!selection) throw Error('请先选择模型')
    await ask(selection.provider + '/' + selection.model + '\n' + value)
    const adapter = ctx.get('llm').get(selection.provider)
    if (!adapter) throw Error('未找到当前模型服务')
    signal = AbortSignal.any([signal, AbortSignal.timeout(90000)])
    const prepared = await adapter.prepareCall({ ...selection, params: { ...selection.params, maxTokens: 1024 } }, { signal })
    const body = buildRequestBody('Respond to the supplied text only.', [{ role: 'user', content: value }], [])
    let text = ''
    let usage
    for await (const chunk of adapter.stream({ ...prepared, request: { ...prepared.request, body } }, signal)) {
      if (chunk.type === 'text-delta') text += chunk.text
      if (chunk.type === 'usage') usage = chunk.usage
      if (chunk.type === 'done') {
        usage = chunk.usage ?? usage
        if (!text) text = chunk.message.content.map(c => c.type === 'text' ? c.text : '').join('')
      }
    }
    return { text: text.slice(0, 16384), usage }
  }
  const root = sessionId && rt.sessions.workspaceOf(sessionId)
  if (!root || !ctx.get('workspaceTrust').isTrusted(root)) throw Error('请先选择已信任的项目会话')
  const preset = ctx.get('permissionPresets').get()
  if (op === 'check' || op === 'git') {
    if (preset === '只读') throw Error('只读模式禁止执行项目命令')
    if (ctx.get('planMode').isActive(sessionId)) throw Error('计划模式禁止执行项目命令')
  }
  await ask(root + '\n' + (op === 'git' ? '读取当前项目的 Git 变更文件名与状态' : value) + (op === 'check' ? '\n权限 · ' + preset + '。项目脚本可以继续执行其他命令。' : ''))
  if (rt.sessions.workspaceOf(sessionId) !== root || !ctx.get('workspaceTrust').isTrusted(root)) throw Error('工作区授权已变化')
  if (op === 'read') {
    const base = await realpath(root)
    const path = normalizePath(await realpath(resolve(base, value)))
    const rel = relative(base, path)
    if (isAbsolute(rel) || rel.startsWith('..')) throw Error('文件不属于当前项目')
    const file = await open(path, 'r')
    try {
      const st = await file.stat()
      if (!st.isFile() || st.nlink !== 1 || st.size > 32768) throw Error('仅可读 32 KiB 以内的普通文件')
      const bytes = Buffer.alloc(32769)
      const { bytesRead } = await file.read(bytes)
      if (bytesRead > 32768) throw Error('文件超过 32 KiB')
      return bytes.toString('utf8', 0, bytesRead)
    } finally { await file.close() }
  }
  if (ctx.get('permissionPresets').get() !== preset || ctx.get('planMode').isActive(sessionId)) throw Error('项目权限已变化')
  const argv = op === 'git'
    ? ['git', '--no-optional-locks', '-c', 'core.fsmonitor=false', 'status', '--porcelain=v1', '-z', '--ignore-submodules=all', '--', '.']
    : shellArgvFor(value)
  const result = await ctx.get('shell').run(argv, {
    cwd: root, timeoutMs: 90000, signal,
    sandboxPolicy: { mode: preset === '完全访问' ? 'danger-full-access' : 'workspace-write', workspaceRoot: root },
  })
  if (result.kind !== 'foreground' || result.aborted || result.timedOut || result.signal) throw Error('检查未正常结束')
  if (typeof result.exitCode !== 'number') throw Error('检查缺少退出码')
  if (op === 'git') {
    if (result.exitCode !== 0) throw Error('Git 状态读取失败，请检查 Git 和工作区')
    const files = parseGitStatusZ(result.stdout)
    const summary = files.slice(0, 80).map(f => f.kind + ' ' + JSON.stringify(f.path)).join('\n')
    return { count: files.length, summary: summary.slice(0, 8192) + (files.length > 80 || summary.length > 8192 ? '\n…已截断' : '') }
  }
  const report = checkReport(value, result.exitCode, result.stdout, result.stderr)
  record?.({ root, command: value, exitCode: result.exitCode, report })
  return studioCheckResult(result.exitCode, report.empty, result.stdout, result.stderr)
}

/** 真实操作和隔离验证使用同一返回契约，完整报告的判定优先于输出片段。 */
export function studioCheckResult(exitCode: number, empty: boolean, stdout: string, stderr: string) {
  const status = exitCode !== 0 ? 'failed' : empty ? 'empty' : 'passed'
  return { status, exitCode, empty, stdout: stdout.slice(-12000), stderr: stderr.slice(-12000) }
}
