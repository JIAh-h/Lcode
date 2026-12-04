import { join } from 'node:path'
import { memoryRoot } from '@lcode/util'
import { USER_MEMORY_FILE } from './index.ts'

/**
 * **`remember` 工具：受控的记忆写入**。
 *
 * ## 为什么需要单独的写工具，不许模型直接 `edit` 记忆文件
 *
 * 实测：模型看到注入的「用户记忆」内容后，会反推出 `~/.lcode/memory/USER.md`
 * 的路径并尝试 `edit`。但那个文件在**工作区外**，`fs` 工具按权限策略判定为
 * 越界（`ET-DENIED`）——这层拦截是对的：通用文件写入不能随便碰工作区外的东西。
 *
 * 于是出现矛盾：模型**知道该记**、也**选对了文件**，就是写不进去。
 *
 * 解法不是放宽 fs 权限（那等于给记忆开一个洞），而是把「写记忆」从一个
 * **通用文件操作**提升为一个**受控能力**：只允许写这三份文件、只允许追加、
 * 不暴露任意路径。
 *
 * ## 三个 scope 与三个文件的对应
 *
 * | scope | 目标文件 | 语义 | 跟着谁走 |
 * |---|---|---|---|
 * | `user` | `<home>/memory/USER.md` | 用户画像（技能、偏好、习惯） | 人 |
 * | `user-instructions` | `<home>/AGENTS.md` | 用户全局指令（跨项目硬约定） | 人 |
 * | `project` | `<workspace>/AGENTS.md` | 项目约定 | 仓库 |
 *
 * **为什么用 enum 而不是让模型自己判断路径**：模型分不清「我这条应该写全局还是
 * 项目」。用 `scope` 把判断显式化，顺带在 schema 的 description 里讲清楚边界。
 * 这比让它猜路径安全得多——猜错的代价是把项目细节泄露到全局、或反过来。
 *
 * ## 只追加，不覆盖整文件
 *
 * 写入采用「读 → 找小节 → 追加」而不是 `writeFileSync` 整体覆盖：
 * - 记忆文件是**多来源共同维护**的（用户手写、模型追加），整体覆盖会冲掉别人的内容
 * - 实测模型用 `edit` 时也是选一段 `old` 替换，说明它理解「增量」语义
 */

/** 记忆写入的范围。 */
export type RememberScope = 'user' | 'user-instructions' | 'project'

export interface RememberDeps {
  /** Lcode home（`~/.lcode`） */
  readonly home: string
  /** 取某个会话的工作区根；没有工作区时返回 undefined */
  readonly workspaceOf: (sessionId: string) => string | undefined
  /** 直接读写文件（注入以便测试） */
  readonly writeFile: (path: string, text: string) => void
  readonly readFile: (path: string) => string | undefined
  readonly ensureDir: (path: string) => void
}

/** 解析 scope 对应的目标文件；无法解析时返回 `undefined` 并给出原因。 */
export function resolveRememberTarget(input: {
  readonly scope: RememberScope
  readonly home: string
  readonly sessionId?: string | undefined
  readonly workspaceOf: (sessionId: string) => string | undefined
}): { readonly path: string; readonly label: string } | { readonly error: string } {
  if (input.scope === 'user') {
    return { path: join(memoryRoot(input.home), USER_MEMORY_FILE), label: '用户画像' }
  }
  if (input.scope === 'user-instructions') {
    return { path: join(input.home, 'AGENTS.md'), label: '用户全局指令' }
  }
  /* project：必须知道工作区，否则不知道写到哪 */
  const sessionId = input.sessionId
  if (sessionId === undefined) {
    return { error: '当前会话没有关联工作区，无法写项目记忆。改用 scope=user 写用户画像，或先打开一个文件夹。' }
  }
  const workspace = input.workspaceOf(sessionId)
  if (workspace === undefined || workspace === '') {
    return { error: '当前会话没有关联工作区，无法写项目记忆。改用 scope=user 写用户画像，或先打开一个文件夹。' }
  }
  return { path: join(workspace, 'AGENTS.md'), label: '项目约定' }
}

/**
 * 把一条内容追加到记忆文件的末尾。
 *
 * 不做「找小节插入」的智能操作：那是猜测，容易把内容塞错位置。
 * 追加到文件末尾 + 带时间标记的条目，语义清晰、不会破坏已有结构。
 */
export function appendMemoryEntry(existing: string | undefined, content: string): string {
  const trimmed = content.trim()
  if (trimmed === '') return existing ?? ''
  const base = (existing ?? '').replace(/\s+$/, '')
  /*
   * 用 `- ` 列表项形式追加：与现有记忆文件的结构（`## 小节` + `- 条目`）一致。
   * 多行内容缩进续行，避免破坏列表结构。
   */
  /*
   * 统一用 `- ` 列表项：与记忆文件既有的「## 小节 + - 条目」结构一致。
   * 空文件也加前缀，否则第一次追加与后续追加的格式不一致（测试发现的）。
   */
  const lines = trimmed.split('\n')
  const first = lines[0] ?? ''
  const rest = lines.slice(1).map((line) => (line.trim() === '' ? '' : `  ${line}`))
  const item = `- ${first}${rest.length === 0 ? '' : '\n' + rest.join('\n')}`
  return base === '' ? `${item}\n` : `${base}\n${item}\n`
}
