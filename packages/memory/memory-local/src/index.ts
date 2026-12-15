import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type {} from '@lcode/context'
import { memoryRoot, normalizePath } from '@lcode/util'
import { collectInstructionChain, readUserInstructions, USER_INSTRUCTIONS_FILE, type InstructionChain } from './instructions.ts'
import { migrateLegacyUserMemory, readIndex, slugify } from './shards.ts'

/**
 * 本地记忆存储（docs/28）。
 *
 * ## 两层记忆，两种归属
 *
 * | 层 | 文件 | 谁写 | 跟着谁走 |
 * |---|---|---|---|
 * | **用户记忆** | `<home>/memory/USER.md` | 用户（可编辑） | 人：换项目也在 |
 * | **项目记忆** | `<workspace>/AGENTS.md` 等 | 人 / 模型候选 + 人确认 | 仓库：团队共享 |
 *
 * ## 与提示缓存的关系（docs/09 §3.2.6）
 *
 * 记忆是**稳定内容**：只有在用户改动它时才变。因此它进系统提示词（稳定前缀），
 * 而不是每轮追加——后者会让前缀每步都断在记忆处。
 *
 * 代价是：**写入记忆 = 一次缓存失效**。所以写入必须批量（会话结束一次），
 * 不能每轮都写。
 */

/** 用户记忆文件名（`<home>/memory/USER.md`） */
export const USER_MEMORY_FILE = 'USER.md'

/**
 * 记忆注入的硬上限。
 *
 * 量级（200 行 / 25KB）：记忆进稳定前缀，
 * 体积直接决定每一步的固定成本。超了就截断并如实告知，而不是无声地撑大前缀。
 */
export const MEMORY_MAX_CHARS = 25_000
export const MEMORY_MAX_LINES = 200

export interface MemoryFileInfo {
  /** 展示用文件名 */
  readonly name: string
  /** 绝对路径（用户记忆）或相对工作区路径（项目记忆） */
  readonly path: string
  readonly chars: number
  readonly lines: number
  readonly updatedAt: number
  /** 是否因超限被截断 */
  readonly truncated: boolean
}

export interface MemorySnapshot {
  /** 用户画像（`<home>/memory/USER.md`）；与全局指令分开，语义不变 */
  readonly user: MemoryFileInfo | null
  /** 当前工作区可见的全局与项目记忆索引 */
  readonly memoryIndex?: string | undefined
  /** 用户全局指令（`<home>/AGENTS.md`），跨项目生效 */
  readonly userInstructions?: MemoryFileInfo | null | undefined
  readonly project: readonly MemoryFileInfo[]
  /** 指令链的诊断信息（哪些因预算省略 / 去重），用于设置页展示与排障 */
  readonly chain?: { readonly omitted: readonly string[]; readonly deduped: readonly string[]; readonly usedBytes: number } | undefined
  /** 真正会被注入的合并文本（已按上限裁剪） */
  readonly injected: string
  /** 注入文本的字符数（用于界面显示成本） */
  readonly injectedChars: number
}

export interface MemoryStore {
  /** 读取当前生效的记忆（不写盘） */
  read(input: {
    readonly home: string
    readonly workspaceRoot?: string | undefined
    /** 当前会话工作目录：决定指令链的「具体」端（monorepo 里改子包时生效） */
    readonly cwd?: string | undefined
  }): MemorySnapshot
  /** 写用户记忆（整文件覆盖）。返回写入后的信息。 */
  writeUser(input: { readonly home: string; readonly text: string }): MemoryFileInfo
  /** 读用户记忆原文（编辑用；不存在返回空串） */
  readUser(input: { readonly home: string }): string
}

declare module '@lcode/context' {
  interface Services { memory: MemoryStore }
}

/**
 * 按行/字符双上限裁剪。
 *
 * 两个上限都要：只有字符上限时，一条超长的单行也能塞进来（行数没超但语义很差）；
 * 只有行数上限时，短行能堆出巨大的体积。
 */
function clamp(text: string): { readonly text: string; readonly truncated: boolean } {
  const lines = text.split('\n')
  let truncated = false
  let kept = lines
  if (kept.length > MEMORY_MAX_LINES) {
    kept = kept.slice(0, MEMORY_MAX_LINES)
    truncated = true
  }
  let out = kept.join('\n')
  if (out.length > MEMORY_MAX_CHARS) {
    out = out.slice(0, MEMORY_MAX_CHARS)
    truncated = true
  }
  return { text: truncated ? `${out}\n\n… (memory truncated at ${MEMORY_MAX_LINES} lines / ${MEMORY_MAX_CHARS} chars)` : out, truncated }
}

function countLines(text: string): number {
  return text === '' ? 0 : text.split('\n').length
}

function info(name: string, path: string, text: string): MemoryFileInfo {
  return {
    name,
    path,
    chars: text.length,
    lines: countLines(text),
    updatedAt: Date.now(),
    truncated: false,
  }
}

/** 取文件 mtime；失败时用当前时间（仅展示，不影响注入）。 */
function timestampOf(path: string): number {
  try {
    return statSync(path).mtimeMs
  } catch {
    return Date.now()
  }
}

function readIfExists(path: string): string | undefined {
  try {
    if (!existsSync(path)) return undefined
    return readFileSync(path, 'utf8')
  } catch {
    return undefined
  }
}


export function createLocalMemoryStore(): MemoryStore {
  return {
    read({ home, workspaceRoot, cwd }) {
      const sections: string[] = []

      /*
       * **用户画像（`memory/USER.md`）排在最前**：个人偏好优先于项目约定。
       *
       * 这是既有契约（有回归测试守着）。它与下面两个来源语义不同：
       * - `USER.md` 是「这个人怎么工作」（技能水平、偏好），设置页可编辑；
       * - `<home>/AGENTS.md` 是「全局硬指令」，跨项目生效；
       * - 项目内的 `AGENTS.md` 链是「这个仓库的约定」。
       */
      const userPath = join(memoryRoot(home), USER_MEMORY_FILE)
      const userText = readIfExists(userPath)
      const user: MemoryFileInfo | null = userText !== undefined && userText.trim() !== ''
        ? { ...info(USER_MEMORY_FILE, userPath, userText), updatedAt: timestampOf(userPath) }
        : null
      if (user !== null) {
        sections.push(`### User memory\n${userText}`)
      }

      /*
       * **项目指令链**。
       *
       * 从工作区根一路列到当前目录的每层候选文件，去重后按「宽泛 → 具体」
       * 排序、按预算裁剪。这样 monorepo 里 packages/a 与 packages/b 各自的
       * AGENTS.md 都能在改对应目录时生效，而不是只读根目录那一份。
       */
      let chain: InstructionChain | undefined
      const project: MemoryFileInfo[] = []
      if (workspaceRoot !== undefined && workspaceRoot !== '') {
        chain = collectInstructionChain({
          workspaceRoot,
          ...(cwd === undefined ? {} : { cwd }),
        })
        for (const file of chain.files) {
          project.push({
            name: file.relPath,
            path: file.absPath,
            chars: file.text.length,
            lines: countLines(file.text),
            updatedAt: timestampOf(file.absPath),
            truncated: file.truncated,
          })
          sections.push(`### Project memory: ${file.relPath}\n${file.text}`)
        }
      }

      /*
       * 用户**全局指令**（`<home>/AGENTS.md`）：跨项目的硬约定。
       *
       * 单独一个字段而不是复用 `user`：`user` 的既有语义是 `memory/USER.md`
       * （用户画像，设置页可编辑），改它的含义会破坏既有调用方与测试。
       */
      let userInstructions: MemoryFileInfo | null = null
      const globalInstructions = readUserInstructions(home)
      if (globalInstructions !== undefined) {
        userInstructions = {
          name: USER_INSTRUCTIONS_FILE,
          path: globalInstructions.path,
          chars: globalInstructions.text.length,
          lines: countLines(globalInstructions.text),
          updatedAt: timestampOf(globalInstructions.path),
          truncated: false,
        }
        sections.push(`### 用户全局指令（AGENTS.md）\n${globalInstructions.text}`)
      }


      /*
       * 只注入全局和当前工作区的记忆索引。
       *
       * 索引只有一行行链接（几百字节），细节由模型按需 read 分片文件——
       * 这样记忆无限增长也不会撑爆常驻前缀。
       */
      /*
       * 旧 `USER.md` → user 分片的一次性迁移。
       *
       * 幂等且非破坏（原文件改名 `.migrated` 留作备份）；已有 user 分片时跳过。
       * 放在 read 里而不是启动钩子：read 是"注入记忆"的唯一入口，
       * 在它之前完成迁移才能保证第一次注入就是新结构。
       */
      try {
        migrateLegacyUserMemory(memoryRoot(home), new Date().toISOString())
      } catch {
        // 迁移失败不影响读取（旧逻辑仍在）
      }

      const memoryIndex = readIndex(memoryRoot(home), workspaceRoot ? slugify(normalizePath(workspaceRoot), 'workspace') : undefined)
      if (memoryIndex !== '') {
        sections.push(`### 记忆索引（每条点开可看详情）\n${memoryIndex}`)
      }

      const merged = sections.join('\n\n')
      const clamped = clamp(merged)
      return {
        user,
        project,
        ...(chain === undefined
          ? {}
          : { chain: { omitted: chain.omitted, deduped: chain.deduped, usedBytes: chain.usedBytes } }),
        ...(memoryIndex === '' ? {} : { memoryIndex }),
        injected: clamped.text,
        injectedChars: clamped.text.length,
        ...(userInstructions === null ? {} : { userInstructions }),
      }
    },

    writeUser({ home, text }) {
      const root = memoryRoot(home)
      mkdirSync(root, { recursive: true })
      const path = join(root, USER_MEMORY_FILE)
      // 末尾统一补一个换行：避免下次追加时黏在最后一行
      writeFileSync(path, text.endsWith('\n') ? text : `${text}\n`, 'utf8')
      return info(USER_MEMORY_FILE, path, text)
    },

    readUser({ home }) {
      return readIfExists(join(memoryRoot(home), USER_MEMORY_FILE)) ?? ''
    },
  }
}

export { appendMemoryEntry, resolveRememberTarget, type RememberScope } from './remember.ts'

export {
  MEMORY_INDEX,
  MAX_INDEX_ENTRIES,
  MAX_SHARD_CHARS,
  deleteShard,
  indexBytes,
  listShards,
  migrateLegacyUserMemory,
  readIndex,
  rebuildIndex,
  renderIndex,
  renderShard,
  slugify,
  writeShard,
  type IndexEntry,
  type MemoryShard,
  type ShardMeta,
  type ShardType,
} from './shards.ts'
