import type { Context } from '@lcode/context'
import type { WorkerCheck } from '@lcode/orchestration'
import type { ToolDefinition } from '@lcode/tools'

/**
 * `dispatch_worker`：Router 派发一个跨会话 worker（26 §3）。
 *
 * ## 为什么它只出现在 Router 会话里
 *
 * 工具本身不做可见性判断——那是 `sessionRoles` 的职责（普通会话与 worker 都看不到
 * 这个工具）。工具这里只负责拒绝真正的越权调用，作为第二道防线。
 *
 * ## 为什么它是**同步回执**而不是等结果
 *
 * Router 派发完就该继续做别的判断。等结果会让 Router 退化成串行执行器，
 * 正是 super-agent 要消除的东西（26 §5.1）。结果通过 `worker/completed` 异步回来。
 */

export interface DispatchWorkerInput {
  readonly repairOnce?: boolean
  readonly checks?: readonly WorkerCheck[]
  readonly task: string
  /** 边界：不要做什么（26 §5.5）。worker 看不到 Router 的对话，只能靠这个知道哪里不该碰 */
  readonly scope?: string
  /** 完成判据：什么算做完（26 §5.5）。不写的话完成标准由 worker 自己定义 */
  readonly doneWhen?: string
  /** Router 的判断依据：为什么派这个、为什么拆（落事件供回放） */
  readonly reason?: string
}

export interface DispatchWorkerResult {
  readonly state: 'dispatched' | 'observed' | 'rejected' | 'queued'
  readonly taskId?: string
  readonly workerSessionId?: string
  readonly message: string
}

export function createDispatchWorkerTool(ctx: Context): ToolDefinition<DispatchWorkerInput, DispatchWorkerResult> {
  return {
    name: 'dispatch_worker',
    description:
      '把一个独立任务派发给 worker（独立会话，异步执行，结果稍后回传）。只传任务、边界与完成判据，不要自己去执行它。' +
      '**数量判断**：一件事只派一个 worker——同一件事派两个不会更快，只会各付一份上下文；' +
      '小到一个人顺手就能做完的事（读一两个文件、答一个问题）不值得拆，直接派一个即可或建议用户用普通会话。',
    card: 'generic',
    inputSchema: {
      type: 'object',
      properties: {
        task: { type: 'string', description: '要派给 worker 的完整任务描述（worker 看不到当前对话，必须自包含）' },
        scope: { type: 'string', description: '边界：明确不要做什么（避免它顺手改了不该改的地方）' },
        repairOnce: { type: 'boolean', description: '仅有单个 fileExists 条件，首轮没有调用工具且文件缺失时，可让原 worker 补做一次。默认关闭。' },
        doneWhen: { type: 'string', description: '完成判据：什么算做完、怎么验证（可检查的条件）' },
        checks: {
          type: 'array', maxItems: 12,
          description: '有明确交付物时填写。新建或修改用 fileChanged，生成物存在用 fileExists，文本包含用 fileContains（需读写过），构建和测试用 commandSucceeded（工作区根目录的前台命令原文）。不额外执行命令。只有全部条件通过才可宣称指定条件已验证。',
          items: {
            type: 'object',
            properties: {
              kind: { type: 'string', enum: ['fileExists', 'fileChanged', 'fileContains', 'commandSucceeded', 'changesWithin'],
                description: 'changesWithin 检查本轮文件操作是否仅涉及指定文件或目录。它不授予写入权限。' },
              path: { type: 'string', description: '文件条件必填工作区相对路径' },
              text: { type: 'string', description: 'fileContains 必填的非敏感文本' },
              command: { type: 'string', description: 'commandSucceeded 必填的完整命令，不要包含凭据' },
            },
            required: ['kind'],
          },
        },
        reason: { type: 'string', description: '为什么派这个任务、为什么需要拆分（会落事件供回放）' },
      },
      required: ['task'],
    },
    async execute(call, opts) {
      const sessionId = sessionIdOf(opts.scope)
      if (sessionId === undefined) throw new Error('dispatch_worker 缺少会话 scope')
      /*
       * 第二道防线：`sessionRoles` 不会把本工具暴露给 worker（工具表里没有），
       * 但工具被直接调用时仍要拒绝。**worker 不能派发 worker**——一旦允许，
       * 取消语义、审计归属、成本预估全部失效（docs/26 §7.5.2）。
       */
      if (ctx.get('sessionRoles').roleOf(sessionId) === 'worker') {
        return { state: 'rejected', message: 'worker 不能派发 worker：跨会话编排最多两层。' }
      }
      const orchestration = ctx.get('orchestration')
      // 按**本会话**的档位判断，不是全局的：勾了 Router 的会话默认 auto，
      // 别的会话仍可能是 observe/off（26 §7.4）。
      if (orchestration.modeFor(sessionId) === 'off') {
        return { state: 'rejected', message: '跨会话编排当前是 off 档，无法派发。' }
      }
      const receipt = await orchestration.dispatch({
        routerSessionId: sessionId,
        task: call.parsed.task,
        ...(call.parsed.repairOnce === true ? { repairOnce: true } : {}),
        ...(call.parsed.checks === undefined ? {} : { checks: call.parsed.checks }),
        ...(call.parsed.scope === undefined ? {} : { scope: call.parsed.scope }),
        ...(call.parsed.doneWhen === undefined ? {} : { doneWhen: call.parsed.doneWhen }),
        ...(call.parsed.reason === undefined ? {} : { reason: call.parsed.reason }),
        ...(opts.signal === undefined ? {} : { signal: opts.signal }),
      })
      if (!receipt.materialized) {
        return {
          state: 'observed',
          taskId: receipt.taskId,
          message: '当前是 observe 档：已记录这次派发意向，但没有真正创建 worker。用户切到 auto 后才会执行。',
        }
      }
      return {
        state: 'dispatched',
        taskId: receipt.taskId,
        workerSessionId: receipt.workerSessionId,
        message:
          '已派发。worker 完成后结果会自动回到这里，不需要你等待。之后要补充要求或回答它的提问，用 inject_worker（taskId 见上）。',
      }
    },
  }
}

function sessionIdOf(scope: unknown): string | undefined {
  if (typeof scope !== 'object' || scope === null) return undefined
  const value = (scope as { readonly sessionId?: unknown }).sessionId
  return typeof value === 'string' && value !== '' ? value : undefined
}
