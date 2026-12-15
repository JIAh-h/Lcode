import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'

/**
 * **记忆分片**：索引 + 单条文件。
 *
 * ## 为什么从「追加到一个大文件」改成「分片」
 *
 * 早期实现把每条记忆追加进 `USER.md` / `AGENTS.md` 同一份文件。问题是：
 *
 * | 问题 | 后果 |
 * |---|---|
 * | 文件无界增长 | 注入成本随记忆条数线性上升，最终撑爆前缀 |
 * | 无法单独删除 | 一条过时记忆混在一堆里，只能手工编辑 |
 * | 无法追溯 | 不知道某条是哪次会话学到的、什么时候改的 |
 * | 无分类 | 项目约定与个人偏好混在一起，检索时无法区分 |
 *
 * 解法是**索引与内容分离**：
 *
 * ```
 * memory/
 * ├── MEMORY.md              ← 索引，只有一行行链接（几百字节）
 * ├── user/<slug>.md         ← 用户画像，一条一个文件
 * ├── feedback/<slug>.md     ← 用户指令
 * └── project/<slug>.md      ← 项目经验（每个项目一个子目录）
 * ```
 *
 * **注入的只是索引**（几百字节，与记忆条数弱相关）；细节由模型按需 `read`。
 * 这样记忆无限增长也不会撑爆常驻上下文——比"加个 25KB 上限然后截断"好得多
 * （截断会丢内容，分片不会）。
 *
 * ## 每条分片的形状
 *
 * ```markdown
 * ---
 * name: pnpm-usage
 * description: 包管理器一律用 pnpm
 * type: project
 * originSessionId: <UUID>
 * modified: 2026-12-04T...
 * ---
 *
 * <事实陈述>
 *
 * **Why**：<为什么这条重要>
 *
 * **How to apply**：
 * - <具体怎么用>
 * ```
 *
 * **`Why` 那段是刻意的**：只记结论的记忆无法被质疑；写清依据，记错时人能一眼
 * 看出推理漏洞。
 *
 * **`originSessionId`** 让每条记忆可追溯回它来源的那次对话——记忆若与事实不符，
 * 能顺着它回去对照原始会话。
 */

/** 记忆分片的三个类别。 */
export type ShardType = 'user' | 'feedback' | 'project'

export const SHARD_TYPES: readonly ShardType[] = ['user', 'feedback', 'project']

/** 索引文件名。 */
export const MEMORY_INDEX = 'MEMORY.md'

/** 单个分片的最大字符数：超过就拒绝（防止一条记忆写成论文）。 */
export const MAX_SHARD_CHARS = 8_000

/** 索引里最多列多少条；超出时提示整理（而不是无限增长）。 */
export const MAX_INDEX_ENTRIES = 120

export interface ShardMeta {
  readonly name: string
  readonly description: string
  readonly type: ShardType
  readonly originSessionId?: string | undefined
  readonly modified: string
}

export interface MemoryShard {
  readonly meta: ShardMeta
  readonly body: string
  /** 相对 `memory/` 的路径，用 `/` 分隔 */
  readonly relPath: string
  readonly absPath: string
}

/**
 * 把一段中文/英文混排的文本压成可做文件名的 slug。
 *
 * 中文不能直接当文件名（跨平台兼容性差、URL 里难读），所以：
 * - ASCII 字母数字保留、转小写、空格转 `-`
 * - 中文等非 ASCII 字符**整段丢弃**，最后用内容哈希补一个短后缀保证唯一
 *
 * 不用纯哈希：文件名里带几个英文词，人翻目录时还能认出来。
 */
export function slugify(text: string, fallback = 'memory'): string {
  const ascii = text
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, ' ')
    .trim()
    .split(/\s+/)
    .filter((part) => part !== '')
    .slice(0, 4)
    .join('-')
  const hash = createHash('sha1').update(text, 'utf8').digest('hex').slice(0, 6)
  const base = ascii === '' ? fallback : ascii.slice(0, 40)
  return `${base}-${hash}`
}

/** 分片所在的目录（相对 `memory/`）。 */
export function shardDirOf(type: ShardType, projectSlug?: string): string {
  if (type !== 'project') return type
  /*
   * 项目记忆按项目分目录：换项目时索引里只看得到自己项目的条目。
   *
   * 放在 home 而不是仓库里是刻意的——记忆是"这个 agent 学到了什么"（个人），
   * 仓库里的 `AGENTS.md` 才是"团队要求什么"（共享）。两者职责不同，
   * 混在一起会让个人经验被提交进代码库。
   */
  return join('project', projectSlug ?? '_unknown')
}

/**
 * 解析一段分片文本（frontmatter + body）。
 *
 * 只认最朴素的 `key: value` 形式，不引入 YAML 解析器——记忆文件是我们自己写的，
 * 格式可控；引入依赖反而不值。
 */
export function parseShard(text: string): { meta: Partial<ShardMeta>; body: string } {
  if (!text.startsWith('---')) {
    return { meta: {}, body: text.trim() }
  }
  const end = text.indexOf('\n---', 3)
  if (end < 0) return { meta: {}, body: text.trim() }
  const front = text.slice(3, end)
  const body = text.slice(end + 4).trim()
  const meta: Record<string, string> = {}
  for (const line of front.split('\n')) {
    const match = /^(\w+):\s*(.*)$/.exec(line.trim())
    if (match?.[1] !== undefined && match[2] !== undefined) meta[match[1]] = match[2].trim()
  }
  return {
    meta: {
      ...(meta['name'] === undefined ? {} : { name: meta['name'] }),
      ...(meta['description'] === undefined ? {} : { description: meta['description'] }),
      ...(meta['type'] === undefined ? {} : { type: meta['type'] as ShardType }),
      ...(meta['originSessionId'] === undefined ? {} : { originSessionId: meta['originSessionId'] }),
      ...(meta['modified'] === undefined ? {} : { modified: meta['modified'] }),
    },
    body,
  }
}

/** 渲染一条分片文件。 */
export function renderShard(meta: ShardMeta, body: string): string {
  return [
    '---',
    `name: ${meta.name}`,
    `description: ${meta.description}`,
    `type: ${meta.type}`,
    ...(meta.originSessionId === undefined ? [] : [`originSessionId: ${meta.originSessionId}`]),
    `modified: ${meta.modified}`,
    '---',
    '',
    body.trim(),
    '',
  ].join('\n')
}

/** 索引里的一行。 */
export interface IndexEntry {
  readonly type: ShardType
  readonly relPath: string
  readonly name: string
  readonly description: string
}

/** 渲染索引文件。 */
export function renderIndex(entries: readonly IndexEntry[]): string {
  const sections: string[] = [
    '# 记忆索引',
    '',
    '> 每行一条记忆，点开链接看详情。索引本身很小，细节按需读取。',
    '',
  ]
  const titles: Record<ShardType, string> = {
    user: '用户画像',
    feedback: '用户指令与反馈',
    project: '项目经验',
  }
  for (const type of SHARD_TYPES) {
    const group = entries.filter((entry) => entry.type === type)
    if (group.length === 0) continue
    sections.push(`## ${titles[type]}`, '')
    for (const entry of group) {
      sections.push(`- [${entry.description || entry.name}](${entry.relPath}) — \`${entry.name}\``)
    }
    sections.push('')
  }
  if (entries.length === 0) {
    sections.push('（还没有任何记忆）', '')
  }
  /*
   * **索引里不写时间戳**。
   *
   * 索引是注入到系统提示词前缀里的（稳定段），任何每次都变的内容都会让
   * 提供方的前缀缓存从那个位置起失效——注释里即使只是 `<!-- updated: ... -->`
   * 也会被算进前缀，等于每次改记忆就把缓存打掉一次（实测：一条记忆写入让
   * system 在第 90% 处变化）。
   *
   * 需要知道"何时更新"的地方自己去读文件 mtime，不要写进内容。
   */
  return sections.join('\n')
}

/** 读一条分片文件为 `MemoryShard`。 */
function readShardFile(absPath: string, relPath: string): MemoryShard | undefined {
  try {
    const parsed = parseShard(readFileSync(absPath, 'utf8'))
    const type = parsed.meta.type
    if (type === undefined || !SHARD_TYPES.includes(type)) return undefined
    return {
      meta: {
        name: parsed.meta.name ?? basename(absPath, '.md'),
        description: parsed.meta.description ?? '',
        type,
        ...(parsed.meta.originSessionId === undefined ? {} : { originSessionId: parsed.meta.originSessionId }),
        modified: parsed.meta.modified ?? '',
      },
      body: parsed.body,
      relPath,
      absPath,
    }
  } catch {
    return undefined
  }
}

/**
 * 扫描 `memory/` 下所有分片，重建索引。
 *
 * **索引是从分片推导出来的**，不是独立维护的状态——这样即使手工删了某个 .md
 * 文件，索引也会在下一次操作时自动修正。避免"索引与内容不一致"。
 */
function collectIndex(root: string, projectSlug?: string): readonly IndexEntry[] {
  const entries: IndexEntry[] = []
  for (const type of SHARD_TYPES) {
    if (type === 'project' && projectSlug === undefined) continue
    const dir = join(root, shardDirOf(type, projectSlug))
    if (!existsSync(dir)) continue
    let names: string[] = []
    try {
      names = readdirSync(dir).filter((name) => name.endsWith('.md'))
    } catch {
      continue
    }
    for (const name of names) {
      const absPath = join(dir, name)
      const relPath = `${shardDirOf(type, projectSlug).split(sepOf()).join('/')}/${name}`
      const shard = readShardFile(absPath, relPath)
      if (shard === undefined) continue
      entries.push({
        type: shard.meta.type,
        relPath,
        name: shard.meta.name,
        description: shard.meta.description,
      })
    }
  }
  entries.sort((a, b) => a.name.localeCompare(b.name))
  return entries
}

/** 公共文件只含全局条目。旧版 MEMORY.md 可能混入上次写入的项目，不能直接注入。 */
export function rebuildIndex(root: string, options: { readonly projectSlug?: string | undefined; readonly now: string }): readonly IndexEntry[] {
  const entries = collectIndex(root, options.projectSlug)
  writeFileSync(join(root, MEMORY_INDEX), renderIndex(entries.filter(entry => entry.type !== 'project')), 'utf8')
  return entries
}

/** 平台分隔符（只在拼相对路径时用）。 */
function sepOf(): string {
  return join('a', 'b').slice(1, -1)
}

/**
 * 写一条记忆分片并重建索引。
 *
 * @returns 写入的分片路径与是否覆盖了已有文件
 */
export function writeShard(input: {
  readonly root: string
  readonly type: ShardType
  readonly content: string
  readonly description?: string | undefined
  readonly originSessionId?: string | undefined
  readonly projectSlug?: string | undefined
  /**
   * 稳定的记忆标识（如 `pnpm-usage`）。**相同 key 会覆盖同一条记忆**。
   *
   * 为什么不从内容推导：内容一改 slug 就变，同一条记忆会被写成两个文件
   * （测试发现的缺陷）。要让"修正一条记忆"生效，key 必须与内容解耦。
   *
   * 省略时回落到从描述推导——那种情况只适合"新增"，不适合"更新"。
   */
  readonly key?: string | undefined
  readonly now: string
}): { readonly shard: MemoryShard; readonly overwritten: boolean } {
  if (input.content.length > MAX_SHARD_CHARS) {
    throw new Error(
      `单条记忆太长（${input.content.length} 字符，上限 ${MAX_SHARD_CHARS}）。` +
        '请拆成多条，或只保留最关键的部分。',
    )
  }
  const dir = join(input.root, shardDirOf(input.type, input.projectSlug))
  mkdirSync(dir, { recursive: true })

  /*
   * slug 由**描述（首行）**决定而不是全文：同一条记忆再次写入时能命中同一个
   * 文件名，从而覆盖更新——这比每次都新建一条更符合"修正一条记忆"的语义。
   */
  const firstLine = input.content.split('\n')[0]?.trim() ?? ''
  const description = (input.description ?? firstLine).slice(0, 120)
  /*
   * 有显式 key 就用它（稳定的记忆标识）；没有才从描述推导。
   * key 也过一遍 slugify，避免调用方传进奇怪字符做文件名。
   */
  const slug = input.key === undefined || input.key.trim() === ''
    ? slugify(description)
    : slugify(input.key, 'memory')
  const absPath = join(dir, `${slug}.md`)
  const overwritten = existsSync(absPath)

  const meta: ShardMeta = {
    name: slug,
    description,
    type: input.type,
    ...(input.originSessionId === undefined ? {} : { originSessionId: input.originSessionId }),
    modified: input.now,
  }
  writeFileSync(absPath, renderShard(meta, input.content), 'utf8')
  rebuildIndex(input.root, { projectSlug: input.projectSlug, now: input.now })

  return {
    shard: readShardFile(absPath, `${shardDirOf(input.type, input.projectSlug).split(sepOf()).join('/')}/${slug}.md`) ?? {
      meta,
      body: input.content,
      relPath: `${shardDirOf(input.type, input.projectSlug).split(sepOf()).join('/')}/${slug}.md`,
      absPath,
    },
    overwritten,
  }
}

/** 列出某类分片（用于设置页展示）。 */
export function listShards(root: string, type: ShardType, projectSlug?: string): readonly MemoryShard[] {
  const dir = join(root, shardDirOf(type, projectSlug))
  if (!existsSync(dir)) return []
  let names: string[] = []
  try {
    names = readdirSync(dir).filter((name) => name.endsWith('.md'))
  } catch {
    return []
  }
  const out: MemoryShard[] = []
  for (const name of names) {
    const shard = readShardFile(join(dir, name), `${type}/${name}`)
    if (shard !== undefined) out.push(shard)
  }
  return out.sort((a, b) => a.meta.name.localeCompare(b.meta.name))
}

/** 删除一条分片并重建索引。 */
export function deleteShard(root: string, relPath: string, options: { readonly projectSlug?: string | undefined; readonly now: string }): boolean {
  const absPath = join(root, relPath)
  if (!existsSync(absPath)) return false
  try {
    unlinkSync(absPath)
    rebuildIndex(root, options)
    return true
  } catch {
    return false
  }
}

/**
 * 把旧的单文件记忆（`memory/USER.md`）迁移成一条分片。
 *
 * 迁移是**非破坏性的**：原文件重命名为 `USER.md.migrated`（留作备份），
 * 不直接删除——用户可能想对照着看原来的写法。
 *
 * 幂等：`USER.md` 不存在、或已经迁移过，都直接返回 `undefined`。
 */
export function migrateLegacyUserMemory(root: string, now: string): MemoryShard | undefined {
  const legacy = join(root, 'USER.md')
  if (!existsSync(legacy)) return undefined
  let text = ''
  try {
    text = readFileSync(legacy, 'utf8').trim()
  } catch {
    return undefined
  }
  if (text === '') return undefined

  /*
   * 已经有 user 类分片时不重复迁移：用户可能已经手工整理过，再迁一次会得到
   * 两条内容相近的记忆。
   */
  if (listShards(root, 'user').length > 0) return undefined

  const result = writeShard({
    root,
    type: 'user',
    content: text,
    description: '用户画像（从旧的 USER.md 迁移）',
    now,
  })
  try {
    renameSync(legacy, `${legacy}.migrated`)
  } catch {
    // 重命名失败不影响迁移结果（分片已写入）；下次还能读到原文
  }
  return result.shard
}

/** 从已有分片按工作区派生，旧数据无需迁移，未选工作区只注入全局条目。 */
export function readIndex(root: string, projectSlug?: string): string {
  const entries = collectIndex(root, projectSlug)
  return entries.length === 0 ? '' : renderIndex(entries).trim()
}

/** 索引文件大小（字节），用于成本观测。 */
export function indexBytes(root: string): number {
  try {
    return statSync(join(root, MEMORY_INDEX)).size
  } catch {
    return 0
  }
}
