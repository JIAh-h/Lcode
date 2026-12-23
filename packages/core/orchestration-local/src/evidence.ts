import { relative, resolve } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { expandHomePath, normalizePath } from '@lcode/util'
import type { SessionEvent } from '@lcode/session'
import { isTaskCheckCommand } from '@lcode/session'

/** 在宿主提取检查摘要。避免把项目脚本的完整输出写入插件元数据。 */
export function checkReport(command: string, exitCode: number, stdout: unknown, stderr: unknown) {
  const output = typeof stdout === 'string' ? stripVTControlCharacters(stdout) : ''
  const errors = typeof stderr === 'string' ? stripVTControlCharacters(stderr) : ''
  const npmMissing = command === 'npm test' && !output.trim() && (
    (exitCode === 127 && /\bnpm: (?:command )?not found\b/.test(errors)) ||
    (exitCode === 1 && /^'npm' (?:is not recognized|不是内部|\uFFFD)/.test(errors)))
  const empty = exitCode === 0 && isTaskCheckCommand(command) && /^(?:# (?:tests|pass) 0|ℹ (?:tests|pass) 0|No test files found\b.*|[ \t]*Tests\s+(?:no tests|[1-9]\d* skipped \(\d+\)))\s*$/m.test(output + '\n' + errors)
  const files = new Set<string>()
  if (/^(?:pnpm|npm|yarn) test(?: |$)/.test(command)) {
    for (const match of output.matchAll(/^[ \t]*[✓√]\s+(\S+)\s+\([1-9]\d* tests?\)/gm)) {
      files.add(normalizePath(match[1]!))
    }
  }
  return { empty, npmMissing, files: [...files] }
}

/** 只认宿主配对后的工具元数据，插件返回的文本不参与取证。 */
export function pluginChecks(meta: unknown, root?: string) {
  const items = (meta as { pluginChecks?: unknown } | undefined)?.pluginChecks
  if (!root || !Array.isArray(items)) return []
  return items.filter((item): item is { command: string; exitCode: number; report?: ReturnType<typeof checkReport> } =>
    item?.root === root && isTaskCheckCommand(item.command) && Number.isInteger(item.exitCode))
}

/** 仅从传入的原始工具结果取证。回合切换和后续文件变更会使旧测试失效。 */
export function collectArtifacts(events: readonly SessionEvent[], tests?: ReadonlySet<string>, root?: string) {
  const calls = new Map<string, { name: string; args: Record<string, unknown>; revision: number }>()
  const changed = new Set<string>()
  const accessed = new Set<string>()
  const reads = new Set<string>()
  const failures = new Set<string>()
  const beforeEdit = new Set<string>()
  const commands = new Map<string, 'passed' | 'failed' | 'unverified'>()
  const suites = new Map<string, Set<string>>()
  let revision = 0
  const invalidate = () => {
    revision++
    commands.clear()
    suites.clear()
  }
  let scopeUncertain = false
  let unsafeRetry = false
  let readFailure = false
  // 只区分命令解释器未能启动 npm 的诊断。测试断言、钩子或其他脚本失败都不能被替代。
  let npmMissing = false
  let directTestAfterMissingNpm = false
  let toolCalls = 0
  let failedToolCalls = 0
  function record(command: string, code: number, report?: ReturnType<typeof checkReport>, interrupted = false) {
    const ok = code === 0 && !interrupted
    suites.delete(command)
    if (command === 'npm test') npmMissing = !interrupted && report?.npmMissing === true
    if (command === 'node --test') directTestAfterMissingNpm = npmMissing
    // 老版插件只记退出码，无法排除空报告。保留失败证据，成功需要重新验证。
    commands.set(command, !ok ? 'failed' : report?.empty === false ? 'passed' : 'unverified')
    if (!ok) {
      failedToolCalls++
      if (!interrupted && isTaskCheckCommand(command)) failures.add(command)
    } else if (report?.empty === false) {
      failures.delete(command)
      if (Array.isArray(report.files) && report.files.length) suites.set(command, new Set(report.files))
    }
  }
  let input: number | undefined
  let output: number | undefined
  for (const event of events) {
    if (event.type === 'turn/start') {
      npmMissing = false
      invalidate()
    }
    if (event.type === 'tool/call') {
      toolCalls++
      const { name, callId } = event.data
      const args = parseRecord(event.data.arguments)
      if (!['read', 'glob', 'grep', 'write', 'edit', 'delete', 'todo_write', 'plugin_search', 'plugin_query'].includes(name)) scopeUncertain = true
      if (name === 'plugin_call') invalidate()
      else if (!['read', 'glob', 'grep', 'write', 'edit', 'shell', 'todo_write', 'plugin_search', 'plugin_query'].includes(name) ||
          (name === 'shell' && tests && !tests.has(args.command as string))) {
        invalidate()
        unsafeRetry = true
      }
      if (name === 'write' || name === 'edit') invalidate()
      calls.set(callId, { name, args, revision })
      if (name === 'shell' && typeof args.command === 'string') {
        if (args.command === 'npm test') {
          npmMissing = false
          directTestAfterMissingNpm = false
        }
        commands.set(args.command, 'unverified')
        suites.delete(args.command)
      }
    }
    if (event.type === 'tool/result' && (!event.surfaceOp || event.surfaceOp === 'append')) {
      const { message, error } = event.data
      const call = calls.get(message.toolCallId)
      if (!call) continue
      calls.delete(message.toolCallId)
      const { name, args } = call
      const failed = error !== undefined || message.isError
      if (failed) {
        if (name === 'read' || name === 'glob' || name === 'grep') readFailure = true
        else unsafeRetry = true
        failedToolCalls++
      }
      if ((name === 'plugin_call' || name === 'shell') && call.revision !== revision) continue
      if (name === 'plugin_call' && !failed) {
        const verified = pluginChecks(event.data.meta, root)
        if (!verified.length) unsafeRetry = true
        for (const item of verified) {
          record(item.command, item.exitCode, item.report)
        }
      }
      if (name === 'shell' && typeof args.command === 'string') {
        const result = parseRecord(message.content)
        const atRoot = args.workdir === undefined || args.workdir === '' ||
          (root !== undefined && typeof args.workdir === 'string' &&
            relative(root, resolve(root, expandHomePath(args.workdir))) === '')
        if (failed) commands.set(args.command, 'failed')
        else if (result.kind === 'foreground' && typeof result.exitCode === 'number' && atRoot) {
          const interrupted = result.signal || result.timedOut || result.aborted
          if (result.signal || result.timedOut || result.aborted) unsafeRetry = true
          record(args.command, result.exitCode, checkReport(args.command, result.exitCode, result.stdout, result.stderr), !!interrupted)
        } else unsafeRetry = true
      }
      if (failed) {
        if (name === 'write' || name === 'edit' || name === 'delete') scopeUncertain = true
        continue
      }
      if (typeof args.path !== 'string') continue
      if (name === 'read') reads.add(args.path)
      if (name === 'write' || name === 'edit' || name === 'delete') {
        for (const cmd of failures) beforeEdit.add(cmd)
        changed.add(args.path)
        invalidate()
      }
      if (name === 'write' || name === 'edit' || name === 'read') accessed.add(args.path)
    }
    if (event.type === 'assistant/message') {
      const usage = event.data.usage
      if (typeof usage?.input === 'number') input = (input ?? 0) + usage.input
      if (typeof usage?.output === 'number') output = (output ?? 0) + usage.output
    }
  }

  const artifacts = {
    changedPaths: [...changed],
    toolCalls,
    failedToolCalls,
    ...(input === undefined && output === undefined
      ? {}
      : { usage: { ...(input === undefined ? {} : { input }), ...(output === undefined ? {} : { output }) } }),
    events: events.length,
  }
  const regressions = [...beforeEdit].filter(cmd => commands.get(cmd) === 'passed')
  return { artifacts, evidence: { changedPaths: artifacts.changedPaths, accessed, reads, commands, suites, regressions,
    scopeUncertain: scopeUncertain || calls.size > 0, directTestAfterMissingNpm: npmMissing && directTestAfterMissingNpm,
    requiresReview: unsafeRetry || calls.size > 0, unsafeRetry: unsafeRetry || readFailure || calls.size > 0 } }
}

export function parseRecord(raw: unknown): Record<string, unknown> {
  if (typeof raw !== 'string') return {}
  try {
    const parsed: unknown = JSON.parse(raw)
    return typeof parsed === 'object' && parsed !== null ? parsed as Record<string, unknown> : {}
  } catch {
    return {}
  }
}
