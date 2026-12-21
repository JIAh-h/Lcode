import type { PlatformSandboxCapabilities, ResolvedSandboxPolicy, SandboxReleaseResult, SandboxService, SandboxStatus, SandboxWrapResult } from '@lcode/sandbox'
import { ERROR_CODES, LcodeErrorImpl } from '@lcode/util'

/** 原生桥自检的最小证明。四项中缺任何一项，都不能把命令当作受保护执行。 */
export interface WindowsSandboxProbe {
  readonly appContainer: boolean
  readonly workspaceAcl: boolean
  readonly networkPolicy: boolean
  readonly jobObject: boolean
  readonly reason?: string | undefined
}

/**
 * Win32 原生桥。
 *
 * AppContainer 的扩展启动属性、SID ACL 与 Job Object 都是 Win32 API，不能由 Node 的
 * `child_process` 模拟。未来的 native helper/addon 只需实现这个小接口；Provider 不会
 * 因为桥接“看起来存在”就宣称受保护，必须由 probe 给出四项可验证事实。
 */
export interface WindowsSandboxBridge {
  probe(): Promise<WindowsSandboxProbe>
  wrap(argv: readonly string[], policy: ResolvedSandboxPolicy): Promise<SandboxWrapResult>
  wrapPty?(argv: readonly string[], policy: ResolvedSandboxPolicy): Promise<SandboxWrapResult>
  releaseWorkspace?(workspace: string): Promise<SandboxReleaseResult>
}

export interface WindowsSandboxOptions {
  /** 注入原生 helper/addon；省略时明确降级，不尝试伪造 AppContainer。 */
  readonly bridge?: WindowsSandboxBridge | undefined
  /** 仅供测试模拟非 Windows 平台；生产环境不应传入。 */
  readonly platform?: NodeJS.Platform | undefined
}

export interface WindowsSandboxBridgeOptions {
  /**
   * 统一进程 Provider 的最小消费协议；`@lcode/subprocess` 结构化满足它。
   * 桥接不直接依赖 Node 的 child_process，也不要求所有宿主携带完整 PTY 能力。
   */
  readonly subprocess: SandboxHelperSubprocess
  /** 开发态/便携包的原生 helper 路径。按顺序尝试，首个能自检的路径会被固定。 */
  readonly helperPaths?: readonly string[] | undefined
  /** 用来验证当前工作区 ACL 的根目录。 */
  readonly workspaceRoot: string
}

export interface SandboxHelperSubprocess {
  spawn(options: { readonly argv: readonly string[] }): Promise<{
    readonly stdout: NodeJS.ReadableStream
    readonly stderr: NodeJS.ReadableStream
    readonly exited: Promise<{ readonly code: number | null; readonly signal: string | null }>
  }>
}

const MECHANISM = 'AppContainer + Job Object'

/**
 * 通过小型 Win32 helper 接入 OS 边界。
 *
 * helper 用一行 JSON 回答 probe；首次获批执行会先以 `--prepare` 授予工作区 ACL、
 * 验证所需网络 capability 并复检，实际命令才由 `--run --workspace ... --` 接管。
 * 它在目标进程退出前持续持有 Job Object，因此关闭 helper 会清理整个子进程树。
 */
export function createWindowsSandboxBridge(options: WindowsSandboxBridgeOptions): WindowsSandboxBridge {
  const paths = options.helperPaths ?? defaultHelperPaths()
  let helperPath: string | undefined

  return {
    async probe(): Promise<WindowsSandboxProbe> {
      for (const candidate of helperPath === undefined ? paths : [helperPath]) {
        const result = await invoke(options.subprocess, [candidate, '--probe', '--workspace', options.workspaceRoot])
        const parsed = parseProbe(result.stdout)
        if (parsed !== undefined) {
          helperPath = candidate
          return parsed
        }
      }
      return {
        appContainer: false,
        workspaceAcl: false,
        networkPolicy: false,
        jobObject: false,
        reason: '未找到可用的 Windows 原生沙箱 helper。请安装包含 lcode-sandbox-win32.exe 的桌面包。',
      }
    },
    async wrap(argv, policy): Promise<SandboxWrapResult> {
      // helper 的命令行协议使用 full-access，未知名称会被当成 workspace-write。
      const mode = policy.mode === 'danger-full-access' ? 'full-access' : policy.mode
      const candidate = helperPath
      if (candidate === undefined) {
        return { enforced: false, wrappedArgv: [...argv], degradationReason: 'Windows 原生沙箱 helper 尚未通过自检。' }
      }
      let prepared: { readonly stdout: string; readonly stderr: string }
      try {
        prepared = await invoke(options.subprocess, [
          candidate, '--prepare', '--workspace', policy.workspaceRoot,
          '--network', policy.allowNetwork === true ? 'allow' : 'deny',
          '--mode', mode,
        ])
      } catch (error) {
        // helper 自身起不来（路径/权限/被杀）时也要给出可定位的原因，而不是只报“包装失败”
        return {
          enforced: false,
          wrappedArgv: [...argv],
          degradationReason: `沙箱 helper 调用失败：${error instanceof Error ? error.message : String(error)}`,
        }
      }
      const proof = parseProbe(prepared.stdout)
      const ready = proof === undefined
        ? false
        : policy.mode === 'danger-full-access'
          ? proof.jobObject
          : isEnforced(proof)
      if (!ready || proof === undefined) {
        return {
          enforced: false,
          wrappedArgv: [...argv],
          degradationReason: proof?.reason ?? (prepared.stderr.trim() || 'Windows 原生 helper 未能完成工作区预检。'),
        }
      }
      /*
       * 环境修正（docs/09 §3.2.6）。
       *
       * helper 由 Electron 主进程启动，继承的是**主进程**的精简 PATH——
       * 用户装的 node / pnpm / git 往往在 shell 的 PATH 里而不在这里。
       * 实测：沙箱里跑 `node --version` 报"不是内部或外部命令"，而宿主明明有 node。
       *
       * 修正方式是**改主进程自己的 `process.env.PATH`**（把注册表的机器+用户 PATH
       * 并进来），让 helper 继承修正后的环境。
       *
       * 为什么不给 CreateProcessW 传自定义环境块：AppContainer 模式下显式环境块
       * 有严格的格式与权限约束，实测（多种大小/内容组合）总是失败（exit 10）。
       * 改 process.env 是父子进程天然共享的通道，零风险。
       */
      mergeRegistryPath()
      return {
        enforced: true,
        mechanism: mode === 'full-access' ? 'Job Object' : MECHANISM,
        wrappedArgv: [candidate, '--run', '--workspace', policy.workspaceRoot, '--network', policy.allowNetwork === true ? 'allow' : 'deny', '--mode', mode, '--', ...argv],
      }
    },
    async wrapPty(argv, policy): Promise<SandboxWrapResult> {
      return this.wrap(argv, policy)
    },
    async releaseWorkspace(workspace): Promise<SandboxReleaseResult> {
      const candidates = helperPath === undefined ? paths : [helperPath]
      for (const candidate of candidates) {
        const result = await invoke(options.subprocess, [candidate, '--revoke', '--workspace', workspace])
        const parsed = parseRelease(result.stdout)
        if (parsed !== undefined) {
          helperPath = candidate
          return parsed
        }
      }
      return { released: false, reason: '未找到可用的 Windows 原生沙箱 helper，无法撤销 AppContainer ACL。' }
    },
  }
}

/**
 * Windows 沙箱 Provider。
 *
 * `bridge` 尚未安装时，这是比 `sandbox-local` 更具体的降级 Provider：它明确说明缺少哪类
 * 原生实现。桥接随后报错或返回未强制结果时，`wrap` 会拒绝启动，绝不回退为裸 argv。
 */
export function createWindowsSandbox(options: WindowsSandboxOptions = {}): SandboxService {
  const platform = options.platform ?? process.platform
  let lastProbe: WindowsSandboxProbe | undefined

  const probe = async (): Promise<WindowsSandboxProbe> => {
    if (platform !== 'win32') return { appContainer: false, workspaceAcl: false, networkPolicy: false, jobObject: false, reason: '当前不是 Windows，不能启用 AppContainer。' }
    if (options.bridge === undefined) {
      return {
        appContainer: false,
        workspaceAcl: false,
        networkPolicy: false,
        jobObject: false,
        reason: 'Windows 原生沙箱桥尚未安装；不会把普通 Node 子进程误报为 AppContainer。',
      }
    }
    try {
      return await options.bridge.probe()
    } catch (cause) {
      return {
        appContainer: false,
        workspaceAcl: false,
        networkPolicy: false,
        jobObject: false,
        reason: `Windows 原生沙箱桥自检失败：${cause instanceof Error ? cause.message : String(cause)}`,
      }
    }
  }

  const status = async (mode?: ResolvedSandboxPolicy['mode']): Promise<SandboxStatus> => {
    lastProbe = await probe()
    // 完全访问无需授予用户目录 AppContainer ACL。仅报告 Job Object 实际提供的边界。
    if (mode === 'danger-full-access' && lastProbe.jobObject) {
      const message = '完全访问下，命令以当前账户权限运行，未启用 AppContainer 文件和网络隔离。'
      const unconfined = { state: 'unavailable' as const, plannedMechanism: MECHANISM, message }
      return {
        available: true, mechanism: 'Job Object', providerAvailable: true, degraded: false,
        knownEscapeSurfaces: [message],
        capabilities: {
          platform: 'win32', mechanism: 'Job Object', reason: '',
          boundaries: {
            filesystem: unconfined, network: unconfined,
            spawn: { state: 'enforced', plannedMechanism: 'Job Object', message: '进程树由 Job Object 管理' },
          },
        },
      }
    }
    const enforced = isEnforced(lastProbe)
    const reason = enforced ? undefined : lastProbe.reason ?? missingBoundaryReason(lastProbe)
    return {
      available: enforced,
      mechanism: enforced ? MECHANISM : 'none',
      knownEscapeSurfaces: enforced ? ['网络 capability 只能按回合开关授予，域名级限制仍由策略层负责'] : missingBoundaries(lastProbe),
      degraded: !enforced,
      ...(reason === undefined ? {} : { reason }),
      providerAvailable: canPrepare(lastProbe),
      capabilities: capabilities(enforced, reason),
    }
  }

  return {
    status,
    async wrap(argv, policy) {
      const current = lastProbe ?? await probe()
      lastProbe = current
      if (!canPrepare(current, policy.mode) || options.bridge === undefined) {
        // 策略层会先读 status 并走审批/拒绝分支；这里保持 SandboxService 的降级形状，
        // 不能把“没有桥”伪装成被包装了。
        return { enforced: false, wrappedArgv: [...argv], degradationReason: current.reason ?? missingBoundaryReason(current) }
      }

      let wrapped: SandboxWrapResult
      try {
        wrapped = await options.bridge.wrap(argv, policy)
      } catch (cause) {
        throw bridgeFailed(cause)
      }
      if (!wrapped.enforced || wrapped.wrappedArgv.length === 0) {
        // 自检与真正启动之间发生变化时，不能因为之前的 status=true 就裸跑。
        throw bridgeFailed(wrapped.degradationReason ?? '原生桥没有返回受约束的启动命令。')
      }
      return { ...wrapped, wrappedArgv: [...wrapped.wrappedArgv] }
    },
    ...(options.bridge?.wrapPty === undefined
      ? {}
      : {
          async wrapPty(argv: readonly string[], policy: ResolvedSandboxPolicy): Promise<SandboxWrapResult> {
            const wrapped = await options.bridge!.wrapPty!(argv, policy)
            if (!wrapped.enforced || wrapped.wrappedArgv.length === 0) throw bridgeFailed(wrapped.degradationReason ?? '原生桥没有返回受约束 PTY argv。')
            return { ...wrapped, wrappedArgv: [...wrapped.wrappedArgv] }
          },
        }),
    async releaseWorkspace(workspace): Promise<SandboxReleaseResult> {
      if (options.bridge?.releaseWorkspace === undefined) {
        return { released: false, reason: '当前 Windows 原生沙箱桥不支持撤销工作区 ACL。' }
      }
      try {
        return await options.bridge.releaseWorkspace(workspace)
      } catch (cause) {
        return { released: false, reason: `撤销 Windows 工作区 ACL 失败：${cause instanceof Error ? cause.message : String(cause)}` }
      }
    },
  }
}

function isEnforced(probe: WindowsSandboxProbe): boolean {
  return probe.appContainer && probe.workspaceAcl && probe.networkPolicy && probe.jobObject
}

/** 首次执行可在获批后由 helper 授予工作区 ACL；其余边界必须已可用。完全访问只需要 Job Object。 */
function canPrepare(probe: WindowsSandboxProbe, mode: ResolvedSandboxPolicy['mode'] = 'workspace-write'): boolean {
  if (mode === 'danger-full-access') return probe.jobObject
  return probe.appContainer && probe.networkPolicy && probe.jobObject
}

function capabilities(enforced: boolean, reason: string | undefined): PlatformSandboxCapabilities {
  const boundary = (message: string) => ({ state: enforced ? 'enforced' as const : 'unavailable' as const, plannedMechanism: MECHANISM, message })
  return {
    platform: 'win32',
    mechanism: enforced ? MECHANISM : 'none',
    boundaries: {
      filesystem: boundary(enforced ? 'AppContainer SID 的工作区 ACL 已生效' : reason ?? '工作区 ACL 未生效'),
      network: boundary(enforced ? 'AppContainer 的 internetClient capability 可按策略授予' : reason ?? '网络能力未受约束'),
      spawn: boundary(enforced ? '进程已由 Job Object 管理' : reason ?? '进程树未由 Job Object 管理'),
    },
    reason: reason ?? '',
  }
}

function missingBoundaries(probe: WindowsSandboxProbe): string[] {
  const missing: string[] = []
  if (!probe.appContainer) missing.push('AppContainer 未生效')
  if (!probe.workspaceAcl) missing.push('工作区 ACL 未生效')
  if (!probe.networkPolicy) missing.push('网络能力未受约束')
  if (!probe.jobObject) missing.push('Job Object 未生效')
  return missing
}

function missingBoundaryReason(probe: WindowsSandboxProbe): string {
  const missing = missingBoundaries(probe)
  return missing.length === 0 ? 'Windows 原生沙箱状态未知。' : `Windows 原生沙箱未完整生效：${missing.join('、')}。`
}

function bridgeFailed(cause: unknown): LcodeErrorImpl {
  const detail = cause instanceof Error ? cause.message : String(cause)
  return new LcodeErrorImpl({
    code: ERROR_CODES.EC_NOT_READY,
    message: `Windows 原生沙箱桥启动失败：${detail}`,
    userMessage: 'Windows 原生沙箱启动失败，已拒绝运行该命令。',
    retryable: false,
    cause,
  })
}

function defaultHelperPaths(): readonly string[] {
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath
  const result: string[] = []
  if (resourcesPath !== undefined && resourcesPath !== '') result.push(`${resourcesPath}\\app\\native\\lcode-sandbox-win32.exe`)
  // `pnpm --filter @lcode/desktop ...` 与直接从仓库根启动都会落到这两个候选之一。
  result.push(`${process.cwd()}\\packages\\sandbox\\sandbox-win32\\native\\lcode-sandbox-win32.exe`)
  result.push(`${process.cwd()}\\native\\lcode-sandbox-win32.exe`)
  return result
}

/**
 * 把当前 `process.env` 写成 **CreateProcessW 标准格式**的 UTF-16LE 环境块文件：
 * `KEY=VALUE\0` 逐条排列，末尾再补一个 `\0`。
 *
 * 写在 home 下的临时目录（而不是 tmp）：helper 以当前用户身份运行，读得到；
 * 每次 wrap 覆盖同一文件，避免堆积。
 */
let mergedDone = false
/**
 * 把注册表的机器+用户 PATH 并进主进程 `process.env.PATH`（docs/09 §3.2.6）。
 *
 * Electron 主进程的 PATH 常常精简到没有用户装的 node / pnpm / git；
 * 沙箱子进程继承它就会"找不到命令"。注册表的 PATH 是用户 shell 会看到的那个，
 * `RegGetValue` 系列在 C++ 层对 REG_EXPAND_SZ 的展开有实测坑，所以放 Node 读
 * （`child_process.execSync('reg query ...')` 拿到的是**已展开**的值）。
 *
 * 只合并一次（幂等）：合并后追加 `;LCODE_SANDBOX_ENV_MERGED` 标记防重复。
 */
function mergeRegistryPath(): void {
  if (mergedDone) return
  mergedDone = true
  try {
    const read = (query: string): string => {
      try {
        const out = require('node:child_process').execSync(query, { encoding: 'utf8', timeout: 5000 })
        const match = /REG_EXPAND_SZ\s+(.*)/s.exec(out) ?? /REG_SZ\s+(.*)/s.exec(out)
        let value = (match?.[1] ?? '').trim()
        // 展开 %VAR% 字面量（注册表 PATH 是 REG_EXPAND_SZ）
        value = value.replace(/%([^%]+)%/g, (_: string, name: string) => process.env[name] ?? '')
        return value
      } catch {
        return ''
      }
    }
    const machine = read('reg query "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment" /v Path')
    const user = read('reg query "HKCU\\Environment" /v Path')
    const extra = [machine, user].filter((p) => p !== '').join(';')
    if (extra === '') return
    const current = process.env.PATH ?? ''
    // 幂等：已经合并过就不再叠加
    if (current.includes('LCODE_SANDBOX_ENV_MERGED')) return
    process.env.PATH = current === '' ? `${extra};LCODE_SANDBOX_ENV_MERGED` : `${current};${extra};LCODE_SANDBOX_ENV_MERGED`
  } catch {
    // 读不到注册表（罕见）：保留原 PATH，只是沙箱里可能找不到某些命令
  }
}

async function invoke(subprocess: SandboxHelperSubprocess, argv: readonly string[]): Promise<{ readonly stdout: string; readonly stderr: string }> {
  const child = await subprocess.spawn({ argv })
  const stdout: Buffer[] = []
  const stderr: Buffer[] = []
  child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk))
  child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk))
  await child.exited
  return { stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8') }
}

function parseProbe(stdout: string): WindowsSandboxProbe | undefined {
  try {
    const value: unknown = JSON.parse(stdout.trim())
    if (typeof value !== 'object' || value === null) return undefined
    const record = value as Record<string, unknown>
    if (typeof record.appContainer !== 'boolean' || typeof record.workspaceAcl !== 'boolean' || typeof record.networkPolicy !== 'boolean' || typeof record.jobObject !== 'boolean') return undefined
    return {
      appContainer: record.appContainer,
      workspaceAcl: record.workspaceAcl,
      networkPolicy: record.networkPolicy,
      jobObject: record.jobObject,
      ...(typeof record.reason === 'string' ? { reason: record.reason } : {}),
    }
  } catch {
    return undefined
  }
}

function parseRelease(stdout: string): SandboxReleaseResult | undefined {
  try {
    const value: unknown = JSON.parse(stdout.trim())
    if (typeof value !== 'object' || value === null) return undefined
    const record = value as Record<string, unknown>
    if (typeof record.released !== 'boolean') return undefined
    return { released: record.released, ...(typeof record.reason === 'string' ? { reason: record.reason } : {}) }
  } catch {
    return undefined
  }
}
