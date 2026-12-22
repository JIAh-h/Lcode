import type { Context } from '@lcode/context'
import type { ApprovalService } from '@lcode/approval'
import { canonicalPath, isInsideWorkspace } from '@lcode/fs'
import type { FsMutationAuthority } from '@lcode/fs'
import type { Impact, SessionService } from '@lcode/session'
import '@lcode/sandbox'
import type { SandboxMode, SandboxService, SandboxStatus } from '@lcode/sandbox'
import type { ToolActionIntent, ToolCall } from '@lcode/tools'
import { withSandboxPolicy, withWebNetworkPolicy } from '@lcode/tools'
import { ERROR_CODES, expandHomePath } from '@lcode/util'
import { evaluate } from './policy.ts'
import { knobsOf } from './permission-presets.ts'
import type { PermissionPreset, PermissionPresetService } from './permission-presets.ts'
import type { WorkspaceTrustService } from './workspace-trust.ts'
import { resolve } from 'node:path'

/**
 * 把权限判定接进工具流水线（12 §6.4；批次⑥）。
 *
 * ## 它做了什么
 *
 * 订阅 `tools/pre-execute`（waterfall），对**工具申报的意图**做判定：
 *
 * | 判定 | 动作 |
 * |---|---|
 * | `allow` | 什么都不做（放行） |
 * | `deny` | 往 `payload.deny` 写理由（注册表会拒掉，**工具体不执行**） |
 * | `ask` | 调 `approval.ask` → **只有 `allowed-once` 才放行** |
 *
 * ## 审批的四种结果都要分别处理
 *
 * - `rejected` → 用户拒绝（`EP-APPROVAL_REJECTED`）
 * - `cancelled` → 请求作废（`EP-APPROVAL_CANCELLED`）
 * - `unavailable` → **没有应答者**，fail-closed（`EP-APPROVAL_UNAVAILABLE`）
 *
 * 把 `unavailable` 读成"没人反对所以放行"是最危险的读法——那正好把 D11 反了过来。
 *
 * ## 会话身份从哪来
 *
 * `scope` 由引擎在每次 `tools.execute` 时传下来（见 `agent-loop` 的 `executeTool`），
 * **不走 ctx 上的全局变量**：多个会话可以并发跑工具，一份全局的"当前会话"
 * 会在并发时互相覆盖——那会让 A 会话的写按 B 会话的工作区做边界判定。
 */

/** 引擎传给每次工具执行的 scope（`ToolRegistry.execute` 的第三参） */
export interface ToolExecutionScope {
  readonly sessionId: string
  /** 发起这次工具调用的 agent；持久终端等资源用它作所有权边界。 */
  readonly agentId: string
}

export interface WebAllowlistPort {
  listFor(workspace: string): readonly string[]
  add(workspace: string, domains: readonly string[]): void
  removeWorkspace?(workspace: string): void
}

/** 跨会话网络审计的写入侧；具体落盘实现由装配层提供。 */
export interface NetworkAuditPort {
  append(entry: {
    readonly sessionId: string
    readonly workspace: string
    readonly tool: string
    readonly domain: string
    readonly decision: 'allowed' | 'denied'
    readonly url?: string | undefined
    readonly detail?: string | undefined
  }): void
}

export interface PolicyHookOptions {
  readonly ctx: Context
  /** 审批服务。缺失 = 一律 `unavailable`（fail-closed），这是**合法**配置（无人值守） */
  readonly approval?: ApprovalService | undefined
  readonly presets: PermissionPresetService
  /** 某个会话的工作区根（从会话 header 的 cwd 读，不是 `process.cwd()`） */
  readonly workspaceOf: (sessionId: string) => string | undefined
  /** 仅供已打开的无项目会话在完全访问下解析本机路径。不会注册为工作区。 */
  readonly localDirectory?: string
  /** 取会话（审批事件要落到它的日志里） */
  readonly getSession: (sessionId: string) => SessionService | undefined
  /** 未明确可信的工作区只允许读取；此服务的持久化不属于工作区。 */
  readonly workspaceTrust?: WorkspaceTrustService | undefined
  /**
   * 应用自己管理的可信写目录（docs/28）：写这些路径不触发越界审批。
   *
   * 目前由装配层注入 `~/.lcode/memory/`——它是应用自己的数据目录，
   * "记住用户偏好"每次都弹审批只会训练用户无脑点允许。
   */
  readonly trustedWriteRoots?: readonly string[] | undefined
  /**
   * 当前 OS 沙箱 Provider。它是可选依赖，便于纯策略测试；桌面运行时必须注入。
   * Provider 报告降级时，策略层决定审批或拒绝，不能继续把裸执行当作受保护执行。
   */
  readonly sandbox?: SandboxService | undefined
  /** "项目已见命令集"（启发式；省略则不据它判定） */
  readonly seenCommands?: ReadonlySet<string> | undefined
  readonly seenDomains?: ReadonlySet<string> | undefined
  /** web 工具的按工作区域名白名单；审批通过的域名会写入这里。 */
  readonly webAllowlist?: WebAllowlistPort | undefined
  /** 跨会话网络审计；省略时只把事实写进会话日志。 */
  readonly networkAudit?: NetworkAuditPort | undefined
  /** 每轮 `web_search` 调用上限；省略不限制。 */
  readonly maxWebSearchesPerTurn?: number | undefined
  /**
   * 文件 Provider 的一次性写入许可。只在本 hook 最终放行之后签发，避免
   * “审批已拒绝、底层却仍能直接写” 的能力旁路。
   */
  readonly mutationAuthority?: FsMutationAuthority | undefined
}

/**
 * 装上审批钩子，返回撤销器。
 *
 * **装上之后，未被许可的副作用不会发生**——这不是"提示"，是拦截：拒掉时
 * 工具体根本不会执行（见 `InMemoryToolRegistry.execute` 的第 3 步）。
 *
 * 处理器签名遵循 `waterfall` 的约定 `(args, next) => R`：改完 `args` 后
 * **必须调 `next()`**，否则整条链短路、注册表拿不到 `pre`（表现为"拒绝失效"）。
 */
export function installPolicyHook(options: PolicyHookOptions): () => void {
  const { ctx, approval, presets, workspaceOf } = options

  const handler = async (
    payload: { call: ToolCall; intent?: ToolActionIntent; scope?: unknown; signal?: AbortSignal; deny?: string },
    next: () => Promise<unknown>,
  ): Promise<unknown> => {
    // 保留上游拒绝原因，不能再弹窗、记允许审计或签发文件许可。
    if (payload.deny !== undefined) return next()
    // 工具没申报意图 = 它声明自己无外部副作用（如纯计算的 todo_write）→ 放行
    if (payload.intent === undefined) return next()

    const sessionId = sessionIdOf(payload.scope)
    if (sessionId === undefined) {
      /*
       * 拿不到会话身份就**判不出**路径边界，而"判不出来"必须按最保守处理。
       * 直接拒绝而不是放行：放行意味着"边界未知时默认可以在任意路径写"，
       * 那正好把 T5 反过来。
       */
      payload.deny = '这个工具调用没有带上会话身份，无法判定路径边界（已按最保守方式拒绝）'
      return next()
    }

    const workspace = workspaceOf(sessionId)
    const preset = presets.get()
    const knobs = knobsOf(preset)
    if (payload.intent.unisolated) {
      const mechanism = payload.intent.unisolated === 'mcp' ? 'MCP 本机进程' : 'SDK 1 进程内插件'
      const session = options.getSession(sessionId)
      const allowed = () => workspace !== undefined && workspaceOf(sessionId) === workspace &&
        options.workspaceTrust?.isTrusted(workspace) === true && presets.get() !== '只读'
      if (!session || !allowed()) {
        payload.deny = mechanism + ' 的操作范围无法隔离，仅可在已信任的工作区和非只读预设下申请调用。'
        return next()
      }
      const reason = mechanism + ' 没有系统级沙箱约束，可能访问工作区外的文件、网络和环境变量。仅在信任来源和本次操作时允许。'
      const result = await requestApproval({
        approval, call: payload.call, intent: payload.intent, session, signal: payload.signal,
        basis: { source: 'preset', presetName: preset, reason },
        impact: { sandbox: { status: 'degraded', mechanism, reason } },
      })
      if (result !== 'allowed-once') payload.deny = denyReason(result)
      else if (payload.signal?.aborted || !allowed()) payload.deny = '审批期间操作已取消或权限已变化，请重新核对。'
      return next()
    }
    // 未选择项目与会话失效是两种状态。只为已打开会话的本机查询提供起点，
    // 不把用户目录设为可信项目，也不扩展文件写入、终端或插件的授权。
    const local = workspace === undefined && knobs.sandboxMode === 'danger-full-access'
      && ['shell', 'read', 'glob', 'grep'].includes(payload.call.name)
      && !payload.intent.paths?.some(p => p.mode === 'write')
      && options.getSession(sessionId) !== undefined
    const workspaceRoot = workspace ?? (local ? options.localDirectory : undefined)
    if (workspaceRoot === undefined) {
      /*
       * 没有工作区 → 无法判定"工作区边界"，但**不能一刀切拒绝所有路径操作**。
       *
       * 应用自己管理的可信目录（`~/.lcode/memory/`，docs/28）不依赖工作区：
       * 用户偏好跟着人走，在「最近任务」这种未选工作区的会话里也要能读写。
       *
       * 判定规则：
       * - **全部路径都在可信目录内** → 放行（写操作还要签发一次性许可，否则
       *   fs 执行层的 `consume` 会照样 ET-DENIED）；
       * - **任何一条落在可信目录之外** → 仍按最保守方式拒绝。
       *
       * 注意这里对 **read 与 write 都生效**：只放写、不放读的话，模型会因为
       * "先 read 确认没记过"这一步被拒而整个放弃（实测过：连续 ET-DENIED 之后
       * 模型转去 try shell/glob，最后告诉用户"我写不进去"）。
       */
      const trustedRoots = options.trustedWriteRoots ?? []
      const touched = payload.intent.paths ?? []
      /*
       * **没有申报任何路径的工具**（如 `session_search`、`todo_write`）不受工作区边界约束：
       * 边界判定的是"能不能碰某个文件"，一个不碰文件的调用没有边界可越。
       *
       * 没有这一条时，纯检索类工具在无工作区的会话里会被误拒——它申报了 intent
       * （`describeAction` 给了摘要），但 `paths` 是空的，一旦走下面的
       * "全部路径都在可信目录内"判定就必然失败。
       */
      if (payload.intent.argv !== undefined) {
        payload.deny = '未设置工作区，无法为命令确定沙箱边界。请先选择工作区。'
        return next()
      }
      if (touched.length === 0) return next()
      const allTrusted = trustedRoots.length > 0
        && touched.every((p) => trustedRoots.some((root) => isInsideWorkspace(canonicalPath(root), canonicalPath(resolve(expandHomePath(p.path))))))
      if (allTrusted) {
        const writes = touched.filter((p) => p.mode === 'write')
        const authority = options.mutationAuthority
        if (authority !== undefined && writes.length > 0) {
          /*
           * 必须签发一次性许可：fs-local 的 `consume` 会校验 `mutationAccess`。
           * 路径按绝对路径规范化——这里没有工作区可作基准，而可信目录本身就是绝对路径。
           */
          authority.grant({ sessionId, callId: payload.call.callId, paths: writes.map((p) => canonicalPath(resolve(expandHomePath(p.path)))) })
        }
        return next()
      }
      payload.deny = '未设置工作区，无法确定路径边界。请先选择工作区。'
      return next()
    }

    /*
     * 把**当前预设**解析出的沙箱档位挂到执行 scope 上：shell / terminal 等工具
     * 必须按同一档位向 OS 沙箱申请，不能再各自硬编码 workspace-write。
     * 网络默认拒绝；shell 的 `network:true` 在审批通过后只对本次调用放开。
     */
    const scopedPolicy = {
      mode: knobs.sandboxMode,
      workspaceRoot,
      allowNetwork: false,
    }
    payload.scope = withSandboxPolicy(payload.scope, scopedPolicy)
    /** 只有本次审批通过时才把网络放开；每次调用都是一次性授权。 */
    const grantNetwork = (): void => {
      if (payload.intent?.network !== true || knobs.sandboxMode === 'read-only') return
      payload.scope = withSandboxPolicy(payload.scope, { ...scopedPolicy, allowNetwork: true })
    }
    /** web 域名边界：审批通过的本次域名 + 工作区已记住的域名。 */
    const approvedHosts = (payload.intent?.domains ?? []).filter((domain) => domain !== '*')
    const allowlistedHosts = [...(options.webAllowlist?.listFor(workspaceRoot) ?? [])]
    const grantWebNetwork = (): void => {
      if (approvedHosts.length === 0 && allowlistedHosts.length === 0) return
      payload.scope = withWebNetworkPolicy(payload.scope, { approvedHosts, allowlistedHosts })
    }
    const hasNetworkIntent = payload.intent.network === true || (payload.intent.domains?.length ?? 0) > 0
    const recordNetwork = (decision: 'allowed' | 'denied', detail?: string): void => {
      if (!hasNetworkIntent) return
      const session = options.getSession(sessionId)
      if (session === undefined) return
      const domains = payload.intent?.domains ?? (payload.intent?.network === true ? ['*'] : [])
      for (const domain of domains) {
        const data = {
          domain,
          decision,
          ...(payload.intent?.url === undefined ? {} : { url: payload.intent.url }),
          ...(detail === undefined ? {} : { detail }),
        }
        session.append({ type: 'network/request', data })
        options.networkAudit?.append({
          sessionId,
          workspace: workspaceRoot,
          tool: payload.call.name,
          domain,
          decision,
          ...(payload.intent?.url === undefined ? {} : { url: payload.intent.url }),
          ...(detail === undefined ? {} : { detail }),
        })
      }
    }
    /** web 域名审批通过后按工作区记住；shell 的 `*` 不写入。 */
    const rememberDomains = (): void => {
      const domains = (payload.intent?.domains ?? []).filter((domain) => domain !== '*')
      if (domains.length > 0) options.webAllowlist?.add(workspaceRoot, domains)
    }
    const seenDomains = new Set([...(options.seenDomains ?? []), ...allowlistedHosts])

    /*
     * 每轮搜索次数上限：控制搜索 API 费用与上下文体积。
     * `tool/call` 由引擎在 execute 之前写入，所以当前这次调用已经在日志里。
     */
    const searchCap = options.maxWebSearchesPerTurn
    if (payload.call.name === 'web_search' && searchCap !== undefined && searchCap > 0) {
      const session = options.getSession(sessionId)
      const calls = session !== undefined && typeof session.events === 'function'
        ? session.events().filter((event) => event.type === 'tool/call')
        : []
      let currentTurn: number | undefined
      for (let index = calls.length - 1; index >= 0; index -= 1) {
        const event = calls[index]
        if (event?.data.callId === payload.call.callId) {
          currentTurn = event.data.turn
          break
        }
      }
      if (currentTurn !== undefined) {
        const used = calls.filter((event) => event.data.turn === currentTurn && event.data.name === 'web_search').length
        if (used > searchCap) {
          payload.deny = `本轮网页搜索次数已达上限（${searchCap} 次）；请先使用已有结果，或在新一轮再搜索。`
          recordNetwork('denied', 'turn-quota')
          return next()
        }
      }
    }

    // 首次打开的目录默认不可信。读取仍可用于了解项目；写、shell 与终端等副作用
    // 必须等用户在桌面弹窗/设置/CLI 显式授予精确目录信任后才进入后续策略与审批。
    if (workspace !== undefined && isMutationIntent(payload.intent) && options.workspaceTrust?.isTrusted(workspaceRoot) === false) {
      payload.deny = '这个工作区尚未被信任；当前只允许读取。请先在工作区提示或设置中选择“信任此文件夹”。'
      return next()
    }

    const verdict = evaluate(
      {
        // 工具名在 `call.name` 上；工具只申报"要碰什么"
        tool: payload.call.name,
        summary: payload.intent.summary,
        ...(payload.intent.paths === undefined ? {} : { paths: payload.intent.paths }),
        ...(payload.intent.argv === undefined ? {} : { argv: payload.intent.argv }),
        ...(payload.intent.domains === undefined ? {} : { domains: payload.intent.domains }),
        ...(payload.intent.url === undefined ? {} : { url: payload.intent.url }),
        ...(payload.intent.network === undefined ? {} : { network: payload.intent.network }),
        ...(payload.intent.networkScope === undefined ? {} : { networkScope: payload.intent.networkScope }),
        ...(payload.intent.env === undefined ? {} : { env: payload.intent.env }),
      },
      {
        preset,
        workspaceRoot,
        ...(options.seenCommands === undefined ? {} : { seenCommands: options.seenCommands }),
        seenDomains,
        ...(options.trustedWriteRoots === undefined ? {} : { trustedWriteRoots: options.trustedWriteRoots }),
      },
    )

    if (verdict.kind === 'deny') {
      recordNetwork('denied', verdict.code)
      payload.deny = verdict.reason
      return next()
    }

    const sandboxStatus = await statusForMutation(options.sandbox, payload.intent, knobs.sandboxMode)
    /*
     * 只读档的硬边界：没有系统级沙箱时，shell/终端等带副作用的调用不能靠
     * “审批一次”放行——那等于只读档名存实亡。Provider 存在但工作区 ACL 尚未
     * 首次授予时 providerAvailable 仍为 true，可以照常走审批 + prepare。
     */
    if (
      knobs.sandboxMode === 'read-only' &&
      isMutationIntent(payload.intent) &&
      sandboxStatus?.providerAvailable !== true
    ) {
      payload.deny = `当前是「只读」预设，但系统级沙箱不可用${sandboxStatus?.reason === undefined ? '' : `（${sandboxStatus.reason}）`}；只读档不会在无约束环境里执行可能产生副作用的操作。`
      return next()
    }
    if (sandboxStatus?.degraded === true) {
      const session = options.getSession(sessionId)
      session?.append({
        type: 'sandbox/degraded',
        data: { reason: sandboxStatus.reason ?? '当前沙箱 Provider 未能强制约束此操作。', mechanism: sandboxStatus.mechanism },
      })

      // `never` 的含义不是“关闭询问就允许裸跑”。没有系统级边界时，不可询问
      // 的自动审批档必须拒绝；否则会把用户选择的“少打扰”变成“无防护”。
      if (knobsOf(presets.get()).approvalPolicy === 'never') {
        payload.deny = `当前沙箱不可用，${sandboxStatus.reason ?? '无法强制约束此操作'}；此预设不询问，已按最保守方式拒绝`
        return next()
      }

      const degradation = sandboxImpact(sandboxStatus, presets.get())
      const forced = verdict.kind === 'ask'
        ? { kind: 'ask' as const, basis: { ...verdict.basis, reason: `${verdict.basis.reason}；${degradation.reason}` }, impact: mergeImpact(verdict.impact, degradation.impact) }
        : { kind: 'ask' as const, basis: degradation.basis, impact: degradation.impact }
      const result = await requestApproval({
        approval,
        call: payload.call,
        intent: payload.intent,
        session,
        signal: payload.signal,
        basis: forced.basis,
        impact: forced.impact,
      })
      if (result !== 'allowed-once') {
        payload.deny = denyReason(result)
        recordNetwork('denied', result)
      } else {
        grantMutation(options.mutationAuthority, payload.call, sessionId, workspaceRoot, payload.intent)
        grantNetwork()
        grantWebNetwork()
        rememberDomains()
        recordNetwork('allowed', 'approved-degraded')
      }
      return next()
    }

    if (verdict.kind === 'ask') {
      // ── ask：问一次。**只有 allowed-once 才放行** ──
      const result = await requestApproval({
        approval,
        call: payload.call,
        intent: payload.intent,
        session: options.getSession(sessionId),
        signal: payload.signal,
        basis: verdict.basis,
        impact: verdict.impact,
      })
      if (result !== 'allowed-once') {
        payload.deny = denyReason(result)
        recordNetwork('denied', result)
      } else {
        rememberDomains()
        recordNetwork('allowed', 'approved')
      }
    }
    // verdict.kind === 'allow'：域名已在白名单/本次无需审批，仍然留下审计。
    if (verdict.kind === 'allow') recordNetwork('allowed', 'allowlisted')

    if (payload.deny === undefined) {
      grantMutation(options.mutationAuthority, payload.call, sessionId, workspaceRoot, payload.intent)
      grantNetwork()
      grantWebNetwork()
    }

    return next()
  }

  return ctx.on('tools/pre-execute', handler as never)
}

function isSandboxRelevant(intent: ToolActionIntent): boolean {
  return isMutationIntent(intent)
}

async function statusForMutation(sandbox: SandboxService | undefined, intent: ToolActionIntent, mode: SandboxMode): Promise<SandboxStatus | undefined> {
  if (sandbox === undefined || !isSandboxRelevant(intent)) return undefined
  try {
    return await sandbox.status(mode)
  } catch {
    // 无法读取 Provider 状态和明确的 degraded 等价：不能把“状态查询出错”解释成安全。
    return {
      available: false,
      mechanism: 'unknown',
      knownEscapeSurfaces: ['沙箱状态不可读取'],
      degraded: true,
      reason: '无法读取当前沙箱状态，无法确认系统级约束是否生效。',
      capabilities: {
        platform: process.platform,
        mechanism: 'unknown',
        boundaries: {
          filesystem: { state: 'unavailable', plannedMechanism: 'unknown', message: '沙箱状态不可读取' },
          network: { state: 'unavailable', plannedMechanism: 'unknown', message: '沙箱状态不可读取' },
          spawn: { state: 'unavailable', plannedMechanism: 'unknown', message: '沙箱状态不可读取' },
        },
        reason: '沙箱状态不可读取',
      },
    }
  }
}

function sandboxImpact(status: SandboxStatus, preset: PermissionPreset): {
  readonly basis: { readonly source: 'preset'; readonly reason: string; readonly presetName: PermissionPreset }
  readonly impact: Impact
  readonly reason: string
} {
  const reason = status.reason ?? `当前 ${status.mechanism} 沙箱未能强制约束此操作`
  return {
    basis: { source: 'preset', reason: `当前操作没有系统级沙箱约束：${reason}`, presetName: preset },
    impact: { sandbox: { status: 'degraded', mechanism: status.mechanism, reason } },
    reason,
  }
}

function mergeImpact(left: Impact, right: Impact): Impact {
  return { ...left, ...right }
}

async function requestApproval(input: {
  readonly approval: ApprovalService | undefined
  readonly call: ToolCall
  readonly intent: ToolActionIntent
  readonly session: SessionService | undefined
  readonly signal: AbortSignal | undefined
  readonly basis: Parameters<ApprovalService['ask']>[0]['basis']
  readonly impact: Impact
}): Promise<'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'> {
  if (input.approval === undefined) return 'unavailable'
  return input.approval.ask(
    {
      callId: input.call.callId,
      action: {
        tool: input.call.name,
        summary: input.intent.summary,
        ...(input.intent.argv === undefined ? {} : { argv: input.intent.argv }),
      },
      basis: input.basis,
      impact: input.impact,
    },
    { session: input.session, ...(input.signal === undefined ? {} : { signal: input.signal }) },
  )
}

function isMutationIntent(intent: ToolActionIntent): boolean {
  return intent.argv !== undefined || intent.paths?.some((path) => path.mode === 'write') === true
}

/** 只签发 write 路径；read/shell 等其它能力不会借文件 broker 获得权限。 */
function grantMutation(
  authority: FsMutationAuthority | undefined,
  call: ToolCall,
  sessionId: string,
  workspaceRoot: string,
  intent: ToolActionIntent,
): void {
  if (authority === undefined) return
  const paths = (intent.paths ?? [])
    .filter((path) => path.mode === 'write')
    .map((path) => canonicalPath(resolve(workspaceRoot, path.path)))
  if (paths.length === 0) return
  authority.grant({ sessionId, callId: call.callId, paths })
}

/** 从 scope 里取出会话 id（形状由引擎保证；非本形状一律当作"拿不到"） */
function sessionIdOf(scope: unknown): string | undefined {
  if (typeof scope !== 'object' || scope === null) return undefined
  const id = (scope as { sessionId?: unknown }).sessionId
  return typeof id === 'string' && id !== '' ? id : undefined
}

function denyReason(result: 'rejected' | 'cancelled' | 'unavailable'): string {
  switch (result) {
    case 'rejected':
      return `用户拒绝了这次操作（${ERROR_CODES.EP_APPROVAL_REJECTED}）`
    case 'cancelled':
      return `这次操作已被取消（${ERROR_CODES.EP_APPROVAL_CANCELLED}）`
    case 'unavailable':
      // 措辞要说清"没人被问到"，而不是"被拒了"——两者对用户的意义完全不同
      return `没有人能确认这次操作，已按最保守方式拒绝（${ERROR_CODES.EP_APPROVAL_UNAVAILABLE}）`
  }
}

export { sessionIdOf }
