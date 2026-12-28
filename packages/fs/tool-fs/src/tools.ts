import { normalizePath } from '@lcode/fs'
import type { FsService } from '@lcode/fs'
import { sandboxPolicyOf } from '@lcode/tools'
import type { ToolDefinition } from '@lcode/tools'
import { expandHomePath } from '@lcode/util'
import { resolve } from 'node:path'

/**
 * 文件工具族（21 §3.1–3.5；批次⑤）。
 *
 * ## 一条贯穿全部五个工具的纪律：**让模型能自己纠错**
 *
 * 每个返回的规范值都带上"它需要知道但拿不到"的信息：
 * - `read` 给 `totalLines` 与 `truncated` → 它知道还有多少没看
 * - `glob`/`grep` 给 `truncated` 与 `total` → 它知道自己的模式太宽
 * - `edit` 失败时说明"出现 N 次" → 它知道该补多少上下文
 *
 * 这不是体贴，是**正确性**：模型看不到文件，唯一的坐标系就是我们返回的这几个数。
 * 少给一个，它就只能猜，而猜错的代价是改错文件。
 *
 * ## 五个工具的 `describeAction`
 *
 * 审批与权限判定要看"这次调用想碰什么"（12 §5.4）。由工具自己申报而不是让策略
 * 去解析 JSON——只有工具知道哪个字段是路径。省略 `describeAction` 的调用
 * 会被策略当成"无副作用"直接放行，所以**有副作用的工具必须申报**。
 */

export interface ToolFsDeps {
  /** 单例 fs（测试/单工作区）或按会话工作区取 fs 的解析器。 */
  readonly fs: FsService | ((workspaceRoot: string, sessionId: string | undefined) => FsService)
  /**
   * 工作区根（**新会话的默认**；也给"拿不到会话"时兜底）。
   *
   * ⚠️ 别拿它当唯一的根：一个进程里可以开着多个工作区的会话，而这个对象是**单例**。
   * 每次调用真正用的是 `workspaceOf(scope.sessionId)`（见下）。
   */
  readonly workspaceRoot: string
  /**
   * 按**会话**取工作区根。
   *
   * 这是"路径在进入 `FsService` 之前已被解析"的那一步（20 §6.1）：
   * `fs` 是单例、只认绝对路径，而相对路径要按**当前会话**的工作区来解。
   * 少了它，A 会话里说 `read hello.txt` 会去 B 会话的工作区找。
   */
  readonly workspaceOf?: ((sessionId: string) => string | undefined) | undefined
  /** 从 `ExecuteOpts.scope` 里取出会话 id（默认认 `{ sessionId }`） */
  readonly sessionIdOf?: ((scope: unknown) => string | undefined) | undefined
  /** 会话范围内的 spill 读取；普通文件系统不会获得 `lcode://` 的解释权。 */
  readonly spill?: {
    read(input: { readonly sessionId: string; readonly locator: string; readonly offset?: number; readonly limit?: number }): Promise<{ readonly text: string; readonly totalLines: number; readonly truncated: boolean }>
  } | undefined
}

/** 把一个路径按工作区解析成绝对路径（POSIX 分隔符，与接口层判定口径一致） */
function absolute(workspaceRoot: string, p: string): string {
  // `~` 展开与策略层共用同一个实现：两边口径不一致会导致"放行了却写不进去"
  return normalizePath(resolve(workspaceRoot, expandHomePath(p)))
}

export function createFsTools(deps: ToolFsDeps): readonly ToolDefinition[] {
  const sessionIdOf = deps.sessionIdOf ?? defaultSessionIdOf

  /**
   * 这次调用该以哪个工作区为根。
   *
   * 优先按会话；取不到会话（或那个会话的工作区查不到）才回落到构造时的根。
   * 回落到 `process.cwd()` 会让"在 A 项目里读 hello.txt"读到 IDE 的目录 —— 实测踩过。
   */
  const rootFor = (opts: { readonly scope?: unknown }): string => {
    const sessionId = sessionIdOf(opts.scope)
    if (sessionId !== undefined) {
      const fromSession = deps.workspaceOf?.(sessionId)
      if (fromSession !== undefined && fromSession !== '') return fromSession
    }
    return sandboxPolicyOf(opts.scope)?.workspaceRoot ?? deps.workspaceRoot
  }

  const fsFor = (opts: { readonly scope?: unknown }): FsService => {
    if (typeof deps.fs === 'function') return deps.fs(rootFor(opts), sessionIdOf(opts.scope))
    return deps.fs
  }

  const read: ToolDefinition = {
    name: 'read',
    effect: 'read',
    description:
      '读取一个文件的内容，按行返回并带行号。用 offset/limit 读大文件的某一段。\n' +
      '返回的 totalLines 是整个文件的行数（不受窗口影响），truncated 表示有没有被窗口截断。\n' +
      '**同一文件不要反复整读**：已经读过就基于拿到的内容推理；' +
      '需要另外几行时用 offset/limit 精确取，别为了"再看看"把整文件再读一遍。',
    card: 'read',
    presentationMeta: (_args, value) => {
      const result = value as { path?: unknown; offset?: unknown; lines?: unknown; totalLines?: unknown; truncated?: unknown }
      return {
        path: typeof result.path === 'string' ? result.path : '',
        offset: typeof result.offset === 'number' ? result.offset : 1,
        lines: Array.isArray(result.lines) ? result.lines : [],
        totalLines: typeof result.totalLines === 'number' ? result.totalLines : 0,
        truncated: result.truncated === true,
      }
    },
    timeoutMs: 10_000,
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '文件路径（绝对路径或相对工作区）' },
        offset: { type: 'number', description: '起始行，从 1 开始（默认 1）' },
        limit: { type: 'number', description: '最多读多少行（默认 2000）' },
      },
      required: ['path'],
    },
    describeAction: (parsed) => {
      const p = parsed as { path: string }
      if (isSpillLocator(p.path)) return { summary: `读取会话中的溢出结果 ${p.path}` }
      return { summary: `读取 ${p.path}`, paths: [{ path: p.path, mode: 'read' }] }
    },
    execute: async (call, opts) => {
      const p = call.parsed as { path: string; offset?: number; limit?: number }
      if (isSpillLocator(p.path)) {
        const sessionId = sessionIdOf(opts.scope)
        if (sessionId === undefined || deps.spill === undefined) throw new Error('spill locator requires an active session')
        const result = await deps.spill.read({
          sessionId,
          locator: p.path,
          ...(p.offset === undefined ? {} : { offset: p.offset }),
          ...(p.limit === undefined ? {} : { limit: p.limit }),
        })
        const offset = Math.max(1, p.offset ?? 1)
        return {
          path: p.path,
          offset,
          lines: result.text === '' ? [] : result.text.split('\n').map((text, index) => ({ number: offset + index, text })),
          totalLines: result.totalLines,
          truncated: result.truncated,
        } as never
      }
      return (await fsFor(opts).read(absolute(rootFor(opts), p.path), {
        ...(p.offset === undefined ? {} : { offset: p.offset }),
        ...(p.limit === undefined ? {} : { limit: p.limit }),
      })) as never
    },
  }

  const write: ToolDefinition = {
    name: 'write',
    effect: 'write',
    description:
      '写入一个文件（整体覆盖，文件不存在则创建）。要改文件的一小部分请用 edit —— ' +
      'write 会把文件内容整个替换掉。',
    card: 'diff',
    presentationMeta: (args, value) => {
      const p = args as { path: string; content: string }
      const result = value as { path?: unknown; bytesWritten?: unknown; created?: unknown; hunks?: unknown }
      const path = typeof result.path === 'string' ? result.path : p.path
      const hunks = Array.isArray(result.hunks) ? result.hunks : []
      const lineCounts = hunks.reduce(
        (counts, h) => {
          if (!isRecord(h)) return counts
          return {
            additions: counts.additions + (Array.isArray(h.newLines) ? h.newLines.length : 0),
            deletions: counts.deletions + (Array.isArray(h.oldLines) ? h.oldLines.length : 0),
          }
        },
        { additions: 0, deletions: 0 },
      )
      return {
        path,
        changes: [{ path, kind: result.created === true ? 'create' : 'modify', additions: lineCounts.additions, deletions: lineCounts.deletions }],
        bytesWritten: typeof result.bytesWritten === 'number' ? result.bytesWritten : 0,
        created: result.created === true,
        hunks,
      }
    },
    timeoutMs: 10_000,
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '文件路径' },
        content: { type: 'string', description: '要写入的完整内容' },
      },
      required: ['path', 'content'],
    },
    describeAction: (parsed) => {
      const p = parsed as { path: string }
      return { summary: `写入 ${p.path}`, paths: [{ path: p.path, mode: 'write' }] }
    },
    execute: async (call, opts) => {
      const p = call.parsed as { path: string; content: string }
      return (await fsFor(opts).write(absolute(rootFor(opts), p.path), p.content, {
        createDirs: true,
        ...mutationAccessFor(call.callId, opts.scope, sessionIdOf),
      })) as never
    },
  }

  const edit: ToolDefinition = {
    name: 'edit',
    effect: 'write',
    description:
      '把文件里的一段文字替换成另一段。old 必须在文件里**唯一出现**，否则会报错让你补充上下文' +
      '（这是刻意的：猜位置会改错地方）。要替换全部匹配就设 replaceAll。',
    card: 'diff',
    presentationMeta: (args, value) => {
      const p = args as { path: string }
      const result = value as { path?: unknown; applied?: unknown; hunks?: unknown }
      const hunks = Array.isArray(result.hunks) ? result.hunks : []
      const path = typeof result.path === 'string' ? result.path : p.path
      return {
        path,
        changes: [{ path, kind: 'modify', additions: hunks.reduce((n, h) => n + (isRecord(h) && Array.isArray(h.newLines) ? h.newLines.length : 0), 0), deletions: hunks.reduce((n, h) => n + (isRecord(h) && Array.isArray(h.oldLines) ? h.oldLines.length : 0), 0) }],
        applied: typeof result.applied === 'number' ? result.applied : 0,
        hunks,
      }
    },
    timeoutMs: 10_000,
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '文件路径' },
        old: { type: 'string', description: '要被替换的文字（需与文件内容逐字符一致）' },
        new: { type: 'string', description: '替换成什么' },
        replaceAll: { type: 'boolean', description: '是否替换全部匹配（默认 false）' },
      },
      required: ['path', 'old', 'new'],
    },
    describeAction: (parsed) => {
      const p = parsed as { path: string }
      return { summary: `编辑 ${p.path}`, paths: [{ path: p.path, mode: 'write' }] }
    },
    execute: async (call, opts) => {
      const p = call.parsed as { path: string; old: string; new: string; replaceAll?: boolean }
      return (await fsFor(opts).edit({
        path: absolute(rootFor(opts), p.path),
        oldText: p.old,
        newText: p.new,
        ...(p.replaceAll === undefined ? {} : { replaceAll: p.replaceAll }),
        ...mutationAccessFor(call.callId, opts.scope, sessionIdOf),
      })) as never
    },
  }

  function searchIntent(parsed: unknown) {
    const { path } = parsed as { path?: string }
    return { summary: `搜索 ${path ?? '.'}`, paths: [{ path: path ?? '.', mode: 'read' as const }] }
  }

  const glob: ToolDefinition = {
    name: 'glob',
    effect: 'read',
    description:
      '单独用 pattern="*" 只列指定目录（默认工作区根）的直接子项，含文件夹。递归搜索文件请用 **/* 或 **/*.ts。返回的 truncated 表示结果被截断了 —— ' +
      '为 true 时请收窄模式，否则你会以为看到了全部。',
    card: 'search',
    presentationMeta: (_args, value) => {
      const result = value as { paths?: unknown; truncated?: unknown; total?: unknown; skipped?: unknown }
      return {
        paths: Array.isArray(result.paths) ? result.paths : [],
        ...(typeof result.skipped === 'number' && result.skipped > 0 ? { skipped: result.skipped } : {}),
        truncated: result.truncated === true,
        total: typeof result.total === 'number' ? result.total : 0,
      }
    },
    timeoutMs: 10_000,
    inputSchema: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: '文件名模式，如 **/*.ts' },
        path: { type: 'string', description: '搜索起点（默认工作区根）' },
        include: { type: 'string', description: '额外的文件名过滤' },
      },
      required: ['pattern'],
    },
    describeAction: searchIntent,
    execute: async (call, opts) => {
      const p = call.parsed as { pattern: string; path?: string; include?: string }
      const root = rootFor(opts)
      const path = p.path === undefined ? root : absolute(root, p.path)
      return (await fsFor(opts).glob(p.pattern, {
        path,
        ...(p.pattern === '*' && p.include === undefined ? { maxResults: 200 } : {}),
        ...(p.include === undefined ? {} : { include: p.include }),
      })) as never
    },
  }

  const grep: ToolDefinition = {
    describeAction: searchIntent,
    name: 'grep',
    effect: 'read',
    description:
      '在指定文件或目录内搜正则，返回 path/line/column。total=0 表示未命中，skipped 表示未能读取的子项数。\n' +
      '**适合**：已知确切标识符或字符串（`createContext`、`TODO:`）、查某符号的引用、确认某段文本是否存在。\n' +
      '**不适合**：不知道关键词时的探索式查找——反复换词 grep 又搜不到是最耗步数的做法，' +
      '这类问题应改用 `code_search` 做语义定位，再用 read 精读命中处。\n' +
      'truncated 为 true 表示结果被截断，请收窄 pattern 或加 path，否则你会误以为找全了。',
    card: 'search',
    presentationMeta: (_args, value) => {
      const result = value as { matches?: unknown; truncated?: unknown; total?: unknown; skipped?: unknown }
      return {
        matches: Array.isArray(result.matches) ? result.matches : [],
        ...(typeof result.skipped === 'number' && result.skipped > 0 ? { skipped: result.skipped } : {}),
        truncated: result.truncated === true,
        total: typeof result.total === 'number' ? result.total : 0,
      }
    },
    timeoutMs: 15_000,
    inputSchema: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: '正则表达式' },
        path: { type: 'string', description: '单个文件或目录，默认工作区根' },
        include: { type: 'string', description: '只搜匹配这个模式的文件' },
      },
      required: ['pattern'],
    },
    execute: async (call, opts) => {
      const p = call.parsed as { pattern: string; path?: string; include?: string }
      const root = rootFor(opts)
      return (await fsFor(opts).grep(p.pattern, {
        path: p.path === undefined ? root : absolute(root, p.path),
        ...(p.include === undefined ? {} : { include: p.include }),
      })) as never
    },
  }

  /*
   * `delete`：模型收尾时清理临时文件。
   *
   * ## 为什么必须是独立工具，而不是让它用 shell 删
   *
   * 两个原因，都实测过：
   * - Windows 沙箱把 `shell` 子进程降到 Low 完整性级别，**删不掉自己刚创建的文件**
   *   （`del` 直接返回"拒绝访问"）；
   * - `shell` 的删除是黑盒：拼错路径就可能删到别的东西，模型也看不见影响面。
   *
   * 这个工具走 `fs` 服务（进程内直接调用），并且只删**单个文件或空目录**，不递归。
   *
   * ## 产物卡片的策略（用户要求的行为）
   *
   * **本轮新建又删掉的文件不显示**——那是一次净效果为零的探针，本该无痕。
   * 只有删掉**任务开始前就存在**的文件才是破坏性变更，必须让用户看见。
   *
   * 判据用 `mtimeMs` 与"本轮开始时间"比较：文件比本轮还新 ⇒ 本轮产物 ⇒ 不报。
   * 这个判据不完美（touch 过的旧文件会误判为新增），但误判方向是**少报**，
   * 对"清理自己的临时文件"这个主场景是安全的；真要误删用户文件时，
   * 权限层仍会按策略拦。
   */
  const remove: ToolDefinition = {
    name: 'delete',
    effect: 'write',
    description:
      '删除一个文件或空目录（不递归）。用于清理你本轮自己创建的临时文件/探针脚本；' +
      '删目录前要先删空它。删除**不可撤销**，删之前确认路径——' +
      '如果它不是你本轮创建的，那是在删用户的东西。',
    card: 'diff',
    presentationMeta: (_args, value) => {
      const result = value as { path?: unknown; kind?: unknown; preexisting?: unknown; size?: unknown }
      const path = typeof result.path === 'string' ? result.path : ''
      /*
       * 只删本轮产物的调用**不产出 changes**：返回空数组后，上层按
       * `editedFiles.length > 0` 判断就不会渲染卡片——正好实现"临时文件无痕"。
       */
      if (result.preexisting !== true) {
        return { path, changes: [], shadowed: true }
      }
      const size = typeof result.size === 'number' ? result.size : 0
      return {
        path,
        changes: [{ path, kind: 'delete', additions: 0, deletions: Math.max(1, Math.ceil(size / 40)) }],
        preexisting: true,
      }
    },
    timeoutMs: 10_000,
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '要删除的文件或空目录路径' },
      },
      required: ['path'],
    },
    describeAction: (parsed) => {
      const p = parsed as { path: string }
      return { summary: `删除 ${p.path}`, paths: [{ path: p.path, mode: 'write' }] }
    },
    execute: async (call, opts) => {
      const p = call.parsed as { path: string }
      const root = rootFor(opts)
      const target = absolute(root, p.path)
      const fs = fsFor(opts)
      /*
       * 先 stat 拿 mtime 与大小：删除之后就查不到了，而这两项正是
       * "要不要给用户看"与"diff 行数"的依据。
       */
      const before = await fs.stat(target)
      const result = await fs.remove(target)
      const turnStartedAt = turnStartTimeOf(opts.scope)
      const preexisting = turnStartedAt !== undefined && before.mtimeMs < turnStartedAt
      return {
        path: result.path,
        kind: result.kind,
        removed: result.removed,
        preexisting,
        size: before.size,
      } as never
    },
  }

  return [read, write, edit, glob, grep, remove] as readonly ToolDefinition[]
}

/**
 * 本轮开始时间（epoch ms）：`scope.turnStartedAt` 由引擎注入。
 *
 * 拿不到时返回 undefined —— 调用方按"不判定为新增"处理（保守：宁可少报，
 * 也不要把真删除藏起来）。这样即使宿主还没接线，行为也是安全的。
 */
function turnStartTimeOf(scope: unknown): number | undefined {
  if (typeof scope !== 'object' || scope === null) return undefined
  const value = (scope as { turnStartedAt?: unknown }).turnStartedAt
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/** 认引擎传下来的 scope 形状（`{ sessionId }`） */
function defaultSessionIdOf(scope: unknown): string | undefined {
  if (typeof scope !== 'object' || scope === null) return undefined
  const id = (scope as { sessionId?: unknown }).sessionId
  return typeof id === 'string' && id !== '' ? id : undefined
}

function isSpillLocator(path: string): boolean {
  return /^lcode:\/\/spill\/[0-9a-f-]{36}$/i.test(path)
}

/**
 * 文件 Provider 的一次性写入许可由策略 hook 按同一 `(sessionId, callId)` 签发。
 * 没有会话身份时不伪造许可：带 broker 的 Provider 会以 ET-DENIED fail-closed。
 */
function mutationAccessFor(
  callId: string,
  scope: unknown,
  sessionIdOf: (scope: unknown) => string | undefined,
): { readonly mutationAccess?: { readonly sessionId: string; readonly callId: string } } {
  const sessionId = sessionIdOf(scope)
  return sessionId === undefined ? {} : { mutationAccess: { sessionId, callId } }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
