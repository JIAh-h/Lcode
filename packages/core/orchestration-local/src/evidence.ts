import { relative, resolve } from 'node:path'
import { expandHomePath } from '@lcode/util'
import type { SessionEvent } from '@lcode/session'
import { isTaskCheckCommand } from '@lcode/session'

/** 只认宿主配对后的工具元数据，插件返回的文本不参与取证。 */
export function pluginChecks(meta: unknown, root?: string) {
  const items = (meta as { pluginChecks?: unknown } | undefined)?.pluginChecks
  if (!root || !Array.isArray(items)) return []
  return items.filter((item): item is { command: string; exitCode: number } =>
    item?.root === root && isTaskCheckCommand(item.command) && Number.isInteger(item.exitCode))
}

/** 仅从传入的原始工具结果取证。回合切换和后续文件变更会使旧测试失效。 */
export function collectArtifacts(events: readonly SessionEvent[], tests?: ReadonlySet<string>, root?: string) {
  const calls = new Map<string, { name: string; args: Record<string, unknown> }>()
  const changed = new Set<string>()
  const accessed = new Set<string>()
  const commands = new Map<string, 'passed' | 'failed' | 'unverified'>()
  let scopeUncertain = false
  let unsafeRetry = false
  let toolCalls = 0
  let failedToolCalls = 0
  let input: number | undefined
  let output: number | undefined
  for (const event of events) {
    if (event.type === 'turn/start') commands.clear()
    if (event.type === 'tool/call') {
      toolCalls++
      const { name, callId } = event.data
      const args = parseRecord(event.data.arguments)
      calls.set(callId, { name, args })
      if (!['read', 'glob', 'grep', 'write', 'edit', 'delete', 'todo_write', 'plugin_search', 'plugin_query'].includes(name)) scopeUncertain = true
      if (name === 'plugin_call') commands.clear()
      else if (!['read', 'glob', 'grep', 'write', 'edit', 'shell', 'todo_write', 'plugin_search', 'plugin_query'].includes(name) ||
          (name === 'shell' && tests && !tests.has(args.command as string))) {
        commands.clear()
        unsafeRetry = true
      }
      if (name === 'write' || name === 'edit') commands.clear()
      if (name === 'shell' && typeof args.command === 'string') commands.set(args.command, 'unverified')
    }
    if (event.type === 'tool/result' && (!event.surfaceOp || event.surfaceOp === 'append')) {
      const { message, error } = event.data
      const call = calls.get(message.toolCallId)
      if (!call) continue
      calls.delete(message.toolCallId)
      const { name, args } = call
      const failed = error !== undefined || message.isError
      if (name === 'plugin_call' && !failed) {
        const verified = pluginChecks(event.data.meta, root)
        if (!verified.length) unsafeRetry = true
        for (const item of verified) {
          commands.set(item.command, item.exitCode === 0 ? 'passed' : 'failed')
          if (item.exitCode !== 0) failedToolCalls++
        }
      }
      if (failed) {
        unsafeRetry = true
        failedToolCalls++
      }
      if (name === 'shell' && typeof args.command === 'string') {
        const result = parseRecord(message.content)
        const atRoot = args.workdir === undefined || args.workdir === '' ||
          (root !== undefined && typeof args.workdir === 'string' &&
            relative(root, resolve(root, expandHomePath(args.workdir))) === '')
        if (failed) commands.set(args.command, 'failed')
        else if (result.kind === 'foreground' && typeof result.exitCode === 'number' && atRoot) {
          const ok = result.exitCode === 0 && !result.signal && !result.timedOut && !result.aborted
          if (result.signal || result.timedOut || result.aborted) unsafeRetry = true
          commands.set(args.command, ok ? 'passed' : 'failed')
          if (!ok) failedToolCalls++
        } else unsafeRetry = true
      }
      if (failed) {
        if (name === 'write' || name === 'edit' || name === 'delete') scopeUncertain = true
        continue
      }
      if (typeof args.path !== 'string') continue
      if (name === 'write' || name === 'edit' || name === 'delete') {
        changed.add(args.path)
        commands.clear()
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
  return { artifacts, evidence: { changedPaths: artifacts.changedPaths, accessed, commands,
    scopeUncertain: scopeUncertain || calls.size > 0, unsafeRetry: unsafeRetry || calls.size > 0 } }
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
