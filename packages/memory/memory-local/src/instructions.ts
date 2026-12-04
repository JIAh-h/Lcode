import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { normalizePath } from '@lcode/util'

/**
 * **指令链的候选发现、去重与预算裁剪**（对齐 DSH 的 `dsh-agent-instructions`）。
 *
 * ## 为什么要做成「链」
 *
 * 单读根目录的 `AGENTS.md` 在 monorepo 里不够用：`packages/a/AGENTS.md` 说"用 X 方式"，
 * `packages/b/AGENTS.md` 说"用 Y 方式"，agent 改 `packages/b` 的代码时必须看到后者。
 *
 * 所以候选要**从工作区根一路列到当前目录**，按「宽泛 → 具体」排序：
 * 越具体的文件优先级越高，预算不够时**先省略宽泛的、最后才截断具体的**。
 *
 * ## 三个关键算法
 *
 * | 算法 | 做法 | 为什么 |
 * |---|---|---|
 * | 候选发现 | 从根到 cwd 每层找候选文件名 | 支持嵌套；不跟随 shell 的 `cd`（不可靠） |
 * | 内容去重 | 去首尾空白后比 SHA-1 | `CLAUDE.md` 复制自 `AGENTS.md` 时不重复注入 |
 * | 预算裁剪 | 按「宽泛→具体」累积，超预算的整份省略；链尾那份截断 | 保证最具体的指令一定可见 |
 *
 * ## 与 DSH 的差异
 *
 * DSH 把指令作为**会话事件**（`user/message` + 变更列表）追加，支持运行时增量对账。
 * Lcode 现在走 `systemPrompt.context` 每次装配重读——语义更简单，但没有"变更通知"。
 * 这里先把发现/去重/预算做对；增量对账等有真实需求再加（它需要新的会话事件类型）。
 */

/** 项目指令候选文件名（宽泛 → 具体的候选组内顺序）。 */
export const PROJECT_CANDIDATES = ['AGENTS.md', 'CLAUDE.md'] as const
/** 本地 overlay：不进版本库，覆盖同名候选的补充。 */
export const LOCAL_OVERLAYS = ['AGENTS.local.md', 'CLAUDE.local.md'] as const
/** 用户全局指令文件名（放在 Lcode home 下）。 */
export const USER_INSTRUCTIONS_FILE = 'AGENTS.md'

/** 单条链的字节预算（与 DSH 默认一致：64 KiB）。 */
export const CHAIN_BUDGET_BYTES = 65_536

export interface InstructionFile {
  /** 相对工作区的路径（展示用，统一用 `/`） */
  readonly relPath: string
  /** 绝对路径 */
  readonly absPath: string
  readonly text: string
  readonly bytes: number
  /** 是否因预算被截断（而不是整份省略） */
  readonly truncated: boolean
}

export interface InstructionChain {
  /** 实际注入的文件（按宽泛 → 具体排序） */
  readonly files: readonly InstructionFile[]
  /** 因预算被整份省略的文件（用于诊断，说明"为什么没看到某份指令"） */
  readonly omitted: readonly string[]
  /** 去重掉的文件（内容与更具体的候选相同） */
  readonly deduped: readonly string[]
  /** 实际占用字节 */
  readonly usedBytes: number
  /** 超出预算被省略或截断 */
  readonly overBudget: boolean
}

/**
 * 计算从工作区根到 `cwd` 的目录链（含两端）。
 *
 * 安全约束：`cwd` 必须在工作区内。越界直接返回空链——绝不能因为路径计算错误
 * 把工作区外的文件当作项目指令读进来（那等于让任意文件都能影响模型行为）。
 */
export function directoryChain(workspaceRoot: string, cwd: string): readonly string[] {
  const root = normalizePath(workspaceRoot)
  const target = normalizePath(cwd)
  const rel = relative(root, target)
  if (rel.startsWith('..') || isAbsolute(rel)) return [root]
  const parts = rel === '' ? [] : rel.split(sep).filter((part) => part !== '')
  /*
   * 全程用正斜杠拼，与 `normalizePath` 的输出保持一致。
   *
   * 不能 `join(root, part)` 后不归一化：`root` 已经是正斜杠形式，`join` 会补上
   * 平台分隔符，产生 `C:/repo\\packages` 这种混合路径——后续 `relative` 与
   * 去重比较都会因此错位（实测踩过）。
   */
  const chain = [root]
  let cursor = root
  for (const part of parts) {
    cursor = `${cursor}/${part}`
    chain.push(cursor)
  }
  return chain
}

/** 内容标识：去首尾空白后取 SHA-1（对齐 DSH 的去重判据）。 */
function digestOf(text: string): string {
  return createHash('sha1').update(text.trim(), 'utf8').digest('hex')
}

/**
 * 发现并组装指令链。
 *
 * @param workspaceRoot 工作区根（绝对路径）
 * @param cwd 当前会话工作目录（绝对路径；省略时用 root）
 * @param budgetBytes 字节预算
 */
export function collectInstructionChain(input: {
  readonly workspaceRoot: string
  readonly cwd?: string | undefined
  readonly budgetBytes?: number | undefined
}): InstructionChain {
  const budget = input.budgetBytes ?? CHAIN_BUDGET_BYTES
  const root = normalizePath(input.workspaceRoot)
  const chain = directoryChain(root, input.cwd ?? root)

  /* ── ① 按目录逐层找候选 ── */
  const found: { relPath: string; absPath: string; text: string; bytes: number }[] = []
  for (const dir of chain) {
    for (const name of PROJECT_CANDIDATES) {
      // dir 已是正斜杠形式；用字符串拼而不是 join，避免混入平台分隔符
      const absPath = `${dir}/${name}`
      const text = readIfExists(absPath)
      if (text === undefined || text.trim() === '') continue
      found.push({
        relPath: toPosix(relative(root, absPath)),
        absPath,
        text,
        bytes: Buffer.byteLength(text, 'utf8'),
      })
    }
    for (const name of LOCAL_OVERLAYS) {
      const absPath = `${dir}/${name}`
      const text = readIfExists(absPath)
      if (text === undefined || text.trim() === '') continue
      found.push({
        relPath: toPosix(relative(root, absPath)),
        absPath,
        text,
        bytes: Buffer.byteLength(text, 'utf8'),
      })
    }
  }
  if (found.length === 0) {
    return { files: [], omitted: [], deduped: [], usedBytes: 0, overBudget: false }
  }

  /*
   * ── ② 去重 ──
   *
   * 反序扫描（具体 → 宽泛）：先见到的是更具体的文件，保留它，后面内容相同的
   * （比如从 `AGENTS.md` 复制出来的 `CLAUDE.md`）标记为去重。
   *
   * 为什么不正序：用户期望"具体的优先"——如果根目录的 AGENTS.md 和子目录的
   * 一模一样，保留子目录那份（它的路径更贴近当前工作位置）。
   */
  const seen = new Map<string, string>() // digest -> 保留的 relPath
  const kept: typeof found = []
  const deduped: string[] = []
  for (let index = found.length - 1; index >= 0; index -= 1) {
    const file = found[index]
    if (file === undefined) continue
    const digest = digestOf(file.text)
    const existing = seen.get(digest)
    if (existing !== undefined) {
      deduped.push(`${file.relPath}（与 ${existing} 内容相同）`)
      continue
    }
    seen.set(digest, file.relPath)
    kept.push(file)
  }
  // 恢复「宽泛 → 具体」顺序
  kept.reverse()

  /*
   * ── ③ 预算裁剪 ──
   *
   * 从**具体到宽泛**累积：具体的文件一定保住，预算不够时牺牲宽泛的。
   *
   * 最有意思的一条规则：**最后纳入的那份可以截断，更宽泛的直接省略**。
   * 理由——只剩半个预算时，给"最具体指令的前半段"比给"根目录指令的前半段"
   * 有用得多：越具体的文件越贴近当前任务。
   */
  const ordered = [...kept] // 宽泛 → 具体
  const accepted: InstructionFile[] = []
  const omitted: string[] = []
  let remaining = budget
  let truncated = false

  for (let index = ordered.length - 1; index >= 0; index -= 1) {
    const file = ordered[index]
    if (file === undefined) continue
    if (file.bytes <= remaining) {
      accepted.push({ ...file, truncated: false })
      remaining -= file.bytes
      continue
    }
    /*
     * 放不下整份：
     * - 还剩可观空间（> 512 字节）→ 截断这一份，之后更宽泛的一律省略
     * - 空间太少 → 直接省略，不再产生碎片
     */
    if (remaining > 512) {
      const slice = sliceUtf8(file.text, remaining - 64)
      accepted.push({ ...file, text: `${slice}\n\n…（指令已按预算截断）`, truncated: true })
      truncated = true
      remaining = 0
    } else {
      omitted.push(file.relPath)
    }
    // 一旦开始截断/省略，后面更宽泛的全部省略（保持「具体优先」）
    for (let rest = index - 1; rest >= 0; rest -= 1) {
      const wider = ordered[rest]
      if (wider !== undefined) omitted.push(wider.relPath)
    }
    break
  }

  accepted.reverse() // 恢复宽泛 → 具体
  const usedBytes = accepted.reduce((sum, file) => sum + Buffer.byteLength(file.text, 'utf8'), 0)
  return {
    files: accepted,
    omitted,
    deduped,
    usedBytes,
    overBudget: truncated || omitted.length > 0,
  }
}

/**
 * 按字节安全截断 UTF-8 文本。
 *
 * 不能直接 `slice(0, n)`：那按 UTF-16 码元切，中文会被切成半个字符（乱码）。
 * 这里退到最近的完整码点边界。
 */
export function sliceUtf8(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return ''
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text
  let bytes = 0
  let end = 0
  for (const char of text) {
    const size = Buffer.byteLength(char, 'utf8')
    if (bytes + size > maxBytes) break
    bytes += size
    end += char.length
  }
  return text.slice(0, end)
}

/** 读用户全局指令（`<home>/AGENTS.md`）；没有就返回 undefined。 */
export function readUserInstructions(home: string): { text: string; path: string } | undefined {
  const path = join(home, USER_INSTRUCTIONS_FILE)
  const text = readIfExists(path)
  if (text === undefined || text.trim() === '') return undefined
  return { text, path }
}

function readIfExists(path: string): string | undefined {
  try {
    if (!existsSync(path)) return undefined
    return readFileSync(path, 'utf8')
  } catch {
    return undefined
  }
}

function toPosix(path: string): string {
  return path.split(sep).join('/')
}

/** 文件是否存在且是普通文件（供调用方做展示）。 */
export function isInstructionFile(path: string): boolean {
  try {
    return existsSync(path) && statSync(path).isFile()
  } catch {
    return false
  }
}

/** 从任意路径向上找项目根（`.git` 标记；找不到时回落到工作区根）。 */
export function findProjectRoot(start: string): string | undefined {
  let cursor = resolve(start)
  for (;;) {
    if (existsSync(join(cursor, '.git'))) return cursor
    const parent = dirname(cursor)
    if (parent === cursor) return undefined
    cursor = parent
  }
}
