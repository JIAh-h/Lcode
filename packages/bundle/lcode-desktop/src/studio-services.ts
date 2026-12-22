import { statSync } from 'node:fs'
import { open, realpath } from 'node:fs/promises'
import { isAbsolute, relative, resolve } from 'node:path'
import { normalizePath } from '@lcode/util'
import { buildRequestBody } from '@lcode/agent-loop'
import { shellArgvFor } from '@lcode/tool-shell'
import { listSessionFiles, loadLog } from '@lcode/session-persistence-jsonl'
import type { SessionEvent } from '@lcode/session'
import type { StudioEffect, UsageRow } from '@lcode/plugin-host'
import type { AgentRuntime } from './agent-runtime.ts'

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

/** 桌面按钮只向用户申请当前这一项操作。执行参数来自已校验的插件请求。 */
export async function studioEffect(rt: AgentRuntime, sessionId: string, effect: Exclude<StudioEffect, { op: 'save' }>,
  signal: AbortSignal, ui: StudioApproval) {
  const { op, value } = effect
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
  if (op === 'check') {
    if (preset === '只读') throw Error('只读模式禁止执行项目命令')
    if (ctx.get('planMode').isActive(sessionId)) throw Error('计划模式禁止执行项目命令')
  }
  await ask(root + '\n' + value + (op === 'check' ? '\n权限 · ' + preset + '。项目脚本可以继续执行其他命令。' : ''))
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
  const result = await ctx.get('shell').run(shellArgvFor(value), {
    cwd: root, timeoutMs: 90000, signal,
    sandboxPolicy: { mode: preset === '完全访问' ? 'danger-full-access' : 'workspace-write', workspaceRoot: root },
  })
  if (result.kind !== 'foreground' || result.aborted || result.timedOut || result.signal) throw Error('检查未正常结束')
  return { exitCode: result.exitCode, stdout: result.stdout.slice(-12000), stderr: result.stderr.slice(-12000) }
}
