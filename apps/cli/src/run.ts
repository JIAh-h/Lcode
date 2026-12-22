import { createInterface } from 'node:readline/promises'
import { readFileSync } from 'node:fs'
import { createAgentRuntime, createDesktopModelFeature } from '@lcode/lcode-desktop'
import { createApprovalService } from '@lcode/approval'
import type { ApprovalChannel, ApprovalRequest } from '@lcode/approval'
import type { SessionEvent, TurnEndReason } from '@lcode/session'
import { deriveDeliverables, deriveTaskProgress } from '@lcode/session'
import { resolveLcodeHome } from '@lcode/util'

interface ParsedRun {
  readonly prompt: string
  readonly cwd?: string | undefined
  readonly session?: string | undefined
  readonly taskFile?: string | undefined
  /** 显式授予本次目标工作区写入与命令权限；不接受隐式继承。 */
  readonly trustWorkspace: boolean
}

export function formatDeliverables(task: Parameters<typeof deriveDeliverables>[0]) {
  const items = deriveDeliverables(task)
  if (items.length < 2) return ''
  return items.map(({ text, after, path, status }, i) => {
    const order = after === undefined ? '' : '（接第 ' + (after + 1) + ' 项）'
    const detail = path ? '文件变更 ' + path + ' [' + status + ']' : '待独立核实'
    return '交付项 ' + (i + 1) + order + ' ' + text + ' · ' + detail + '\n'
  }).join('')
}

/** 无 GUI 的完整任务入口：复用桌面端同一套 runtime、工具、审批和事件协议。 */
export async function runTaskCommand(argv: readonly string[]): Promise<number> {
  const parsed = parseRunArgs(argv)
  let prompt = parsed.prompt
  if (parsed.taskFile !== undefined) {
    if (prompt !== '') {
      console.error('--task-file 不能与位置任务描述同时使用')
      return 1
    }
    try {
      prompt = readFileSync(parsed.taskFile, 'utf8').replace(/^\uFEFF/, '').trim()
    } catch (error) {
      console.error(`无法读取任务文件：${error instanceof Error ? error.message : String(error)}`)
      return 1
    }
  }
  const taskMode = parseExplicitTask(prompt)
  if (parsed.prompt === '' && parsed.session === undefined && parsed.taskFile === undefined) {
    console.error('run 需要任务描述，或使用 --session <id> 继续已有会话')
    return 1
  }
  if (taskMode.kind === 'invalid') {
    console.error(taskMode.error)
    return 1
  }
  if (taskMode.kind === 'continue' && parsed.session === undefined) {
    console.error('/continue-task 需要同时指定 --session <id>')
    return 1
  }
  if (parsed.taskFile !== undefined && taskMode.kind !== 'task') {
    console.error('任务文件必须以 /task <目标> 开始')
    return 1
  }

  const approval = createCliApprovalChannel()
  const home = resolveLcodeHome()
  const modelFeature = await createDesktopModelFeature({ home })
  try {
    const runtime = await createAgentRuntime({
      home,
      services: modelFeature.services,
      approval: createApprovalService({ channel: approval }),
      profile: 'cli-default',
    })
    let sessionId = parsed.session
    let agentId: string | undefined
    let stopEvents: (() => void) | undefined

    try {
      if (sessionId === undefined) {
        const created = await runtime.sessions.create({
          cwd: parsed.cwd ?? process.cwd(),
          ...(prompt === '' ? {} : { title: prompt.split('\n')[0]?.slice(0, 80) }),
        })
        sessionId = created.session_id
        console.error(`会话：${sessionId}`)
      } else {
        await runtime.sessions.resume({ session_id: sessionId })
      }

      const activeSessionId = sessionId
      if (activeSessionId === undefined) throw new Error('会话创建失败：缺少 session_id')
      if (parsed.trustWorkspace) {
        const workspace = runtime.sessions.workspaceOf(activeSessionId)
        if (workspace === undefined) throw new Error('无法确定会话工作区，拒绝授予信任')
        runtime.ctx.get('workspaceTrust').setTrusted(workspace, true)
        console.error(`已信任工作区：${workspace}`)
      }
      agentId = (await runtime.agents.resume({ session_id: activeSessionId })).agent_id
      const activeAgentId = agentId
      const finished = waitForTurn(runtime, activeSessionId)
      stopEvents = finished.stop
      const onSigint = (): void => {
        if (agentId !== undefined) void runtime.agents.cancel({ agent_id: agentId, cause: 'user' })
      }
      process.once('SIGINT', onSigint)
      try {
        const resumed = prompt === '' && (await runtime.agents.resumeTurn({ agent_id: activeAgentId })).resumed
        if (!resumed) await runtime.agents.followup({
          agent_id: activeAgentId,
          content: [{ type: 'text', text: prompt === '' ? '继续完成尚未完成的任务。' : prompt }],
        })
        const reason = await finished.done
        if (reason !== 'completed') return 130
        const progress = deriveTaskProgress(runtime.sessions.sessionServiceFor(activeSessionId).events())
        if (progress !== undefined || taskMode.kind === 'task' || taskMode.kind === 'continue') {
          if (!progress || !['passed', 'failed', 'unverified', 'blocked'].includes(progress.status)) {
            console.error('\n任务尚无最终验收结果，不能返回成功。')
            return 2
          }
          process.stderr.write(`\n任务验收：${progress.status}\n`)
          process.stderr.write(formatDeliverables(progress))
          for (const [i, check] of progress.checks.entries()) {
            const detail = check.kind === 'commandSucceeded' ? check.command : check.path
            process.stderr.write(`- [${progress.results?.[i]?.status ?? 'unverified'}] ${check.kind} ${detail}\n`)
          }
          if (progress.protectedPaths?.length) process.stderr.write('续跑保护 ' + progress.protectedPaths.join(', ') + '\n')
          if (progress.regressions?.length) process.stderr.write('修改前失败，修改后通过 ' + progress.regressions.join(', ') + '\n')
          if (progress.changedPaths.length) process.stderr.write('变更文件 ' + progress.changedPaths.join(', ') + '\n')
          const usage = progress.usage
          if (usage) process.stderr.write(`耗时 ${usage.elapsedMs} ms · ${usage.tokens} tokens${usage.incomplete ? '（用量不完整）' : ''}${usage.cost === undefined ? '' : ' · 预估费用 ' + usage.cost.toFixed(4)}\n`)
          for (const reason of progress.reasons) process.stderr.write(`- ${reason}\n`)
          for (const warning of progress.warnings) process.stderr.write(`警告：${warning}\n`)
          return progress.status === 'passed' ? 0 : 2
        }
        return 0
      } finally {
        process.off('SIGINT', onSigint)
      }
    } finally {
      stopEvents?.()
      await runtime.dispose()
    }
  } catch (err) {
    const code = (err as { code?: string }).code
    const userMessage = (err as { userMessage?: string }).userMessage
    console.error(code === undefined ? String(err) : `${code} — ${userMessage ?? String(err)}`)
    return 1
  } finally {
    approval.close?.()
    modelFeature.dispose()
  }
}

export function parseRunArgs(argv: readonly string[]): ParsedRun {
  const prompt: string[] = []
  let cwd: string | undefined
  let session: string | undefined
  let trustWorkspace = false
  let taskFile: string | undefined
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--cwd') {
      cwd = argv[i + 1]
      i += 1
      continue
    }
    if (arg === '--session') {
      session = argv[i + 1]
      i += 1
      continue
    }
    if (arg === '--task-file') {
      taskFile = argv[i + 1]
      if (taskFile === undefined || taskFile.startsWith('--')) taskFile = ''
      i += 1
      continue
    }
    if (arg === '--trust-workspace') {
      trustWorkspace = true
      continue
    }
    if (arg !== undefined) prompt.push(arg)
  }
  return { prompt: prompt.join(' ').trim(), cwd, session, ...(taskFile === undefined ? {} : { taskFile }), trustWorkspace }
}

export type ExplicitTaskInput =
  | { readonly kind: 'task'; readonly goal: string; readonly source: string }
  | { readonly kind: 'continue'; readonly goal: string; readonly source: string }
  | { readonly kind: 'chat'; readonly goal: ''; readonly source: string }
  | { readonly kind: 'invalid'; readonly error: string; readonly source: string }

/** Parse the explicit task DSL without executing shell text or reading arbitrary paths. */
export function parseExplicitTask(source: string): ExplicitTaskInput {
  const lines = source.replace(/^\uFEFF/, '').split(/\r?\n/)
  const first = lines[0]?.trim() ?? ''
  if (first === '/task') {
    return { kind: 'invalid', error: '/task 后需要填写任务目标', source }
  }
  if (/^\/task\s/.test(first)) return { kind: 'task', goal: first.slice(6).trim(), source }
  if (/^\/continue-task(?:\s|$)/.test(first)) {
    return { kind: 'continue', goal: first.slice('/continue-task'.length).trim(), source }
  }
  return { kind: 'chat', goal: '', source }
}

function waitForTurn(runtime: Awaited<ReturnType<typeof createAgentRuntime>>, sessionId: string): {
  readonly done: Promise<TurnEndReason>
  readonly stop: () => void
} {
  let turn: number | undefined
  let resolveDone: ((reason: TurnEndReason) => void) | undefined
  const done = new Promise<TurnEndReason>((resolve) => {
    resolveDone = resolve
  })
  const stop = runtime.watchSession(sessionId, (event: SessionEvent) => {
    if (event.type === 'turn/start') {
      turn = event.data.turn
      return
    }
    if (event.type === 'request/retry') {
      const { code, attempt, maxAttempts, delayMs } = event.data
      process.stderr.write(`\n[${code}] 等待 ${Math.ceil(delayMs / 1000)} 秒后尝试模型请求（${attempt}/${maxAttempts}）\n`)
      return
    }
    if (event.type === 'assistant/chunk') {
      if (event.data.chunk.type === 'text-delta') process.stdout.write(event.data.chunk.text)
      return
    }
    if (event.type === 'tool/call') {
      process.stderr.write(`\n[${event.data.name}] 工具执行中\n`)
      return
    }
    if (event.type === 'tool/result' && event.data.error !== undefined) {
      process.stderr.write(`[tool error] ${event.data.error.code}\n`)
      return
    }
    if (event.type === 'turn/end' && turn === event.data.turn) {
      process.stdout.write('\n')
      resolveDone?.(event.data.reason)
    }
  })
  return { done, stop }
}

function createCliApprovalChannel(): ApprovalChannel & { close?: () => void } {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    // CI / 管道没有人可以回答：让审批服务走 unavailable，严格拒绝副作用。
    return { ask: async () => undefined }
  }
  const readline = createInterface({ input: process.stdin, output: process.stderr })
  return {
    async ask(request: ApprovalRequest) {
      process.stderr.write(`\n需要确认：${request.action.summary}\n`)
      const answer = await readline.question('允许这一次？[y/N] ')
      return /^y(?:es)?$/i.test(answer.trim()) ? 'allowed-once' : 'rejected'
    },
    close: () => readline.close(),
  }
}
