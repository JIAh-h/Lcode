import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  MEMORY_INDEX,
  deleteShard,
  listShards,
  migrateLegacyUserMemory,
  parseShard,
  readIndex,
  rebuildIndex,
  renderShard,
  slugify,
  writeShard,
} from './shards.ts'

let root: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'lcode-shards-'))
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

const NOW = '2026-12-04T00:00:00.000Z'

describe('slug 生成', () => {
  it('英文转小写连字符', () => {
    expect(slugify('PnPm Usage Rule')).toMatch(/^pnpm-usage-rule-[0-9a-f]{6}$/)
  })

  it('中文整段丢弃但仍生成唯一名（靠哈希）', () => {
    const a = slugify('包管理器用 pnpm')
    const b = slugify('完全不同的中文描述')
    expect(a).toMatch(/^pnpm-[0-9a-f]{6}$/)
    expect(a).not.toBe(b)
  })

  it('同一输入稳定', () => {
    expect(slugify('same input')).toBe(slugify('same input'))
  })
})

describe('分片渲染与解析', () => {
  it('往返一致', () => {
    const meta = { name: 'x-abc123', description: '测试', type: 'project' as const, modified: NOW }
    const text = renderShard(meta, '正文内容')
    const parsed = parseShard(text)
    expect(parsed.body).toBe('正文内容')
    expect(parsed.meta.name).toBe('x-abc123')
    expect(parsed.meta.type).toBe('project')
  })

  it('无 frontmatter 时整段当正文', () => {
    const parsed = parseShard('就是一段文本')
    expect(parsed.body).toBe('就是一段文本')
    expect(parsed.meta.name).toBeUndefined()
  })

  it('originSessionId 可选', () => {
    const withId = renderShard({ name: 'a', description: 'd', type: 'user', originSessionId: 'sess-1', modified: NOW }, 'b')
    expect(withId).toContain('originSessionId: sess-1')
    const without = renderShard({ name: 'a', description: 'd', type: 'user', modified: NOW }, 'b')
    expect(without).not.toContain('originSessionId')
  })
})

describe('写入与索引', () => {
  it('写入分片后自动生成索引', () => {
    writeShard({ root, type: 'project', content: '项目用 pnpm', projectSlug: 'lcode', now: NOW })
    expect(existsSync(join(root, MEMORY_INDEX))).toBe(true)
    expect(readIndex(root)).not.toContain('项目用 pnpm')
    expect(readIndex(root, 'other')).not.toContain('项目用 pnpm')
    const index = readIndex(root, 'lcode')
    expect(index).toContain('项目用 pnpm')
    expect(index).toContain('project/lcode/')
  })

  it('索引只含链接，不含正文细节', () => {
    const longBody = '这是一段很长的正文。'.repeat(50)
    writeShard({ root, type: 'user', content: `用户画像摘要\n${longBody}`, now: NOW })
    const index = readIndex(root)
    // 索引里有描述（首行），但没有全文
    expect(index).toContain('用户画像摘要')
    expect(index.length).toBeLessThan(longBody.length)
  })

  it('相同 key 再次写入 → 覆盖同一条记忆', () => {
    const first = writeShard({ root, type: 'user', content: '偏好：用 pnpm', key: 'package-manager', now: NOW })
    const second = writeShard({ root, type: 'user', content: '偏好：用 pnpm 和 vitest', key: 'package-manager', now: NOW })
    expect(first.overwritten).toBe(false)
    expect(second.overwritten).toBe(true)
    expect(listShards(root, 'user')).toHaveLength(1)
    expect(listShards(root, 'user')[0]?.body).toContain('vitest')
  })

  it('不给 key 时从描述推导，内容改了会变成新文件（这是已知行为）', () => {
    const a = writeShard({ root, type: 'user', content: '偏好 A', now: NOW })
    const b = writeShard({ root, type: 'user', content: '偏好 B', now: NOW })
    expect(a.shard.meta.name).not.toBe(b.shard.meta.name)
    expect(listShards(root, 'user')).toHaveLength(2)
  })

  it('三类分片分目录存放', () => {
    writeShard({ root, type: 'user', content: 'A', now: NOW })
    writeShard({ root, type: 'feedback', content: 'B', now: NOW })
    writeShard({ root, type: 'project', content: 'C', projectSlug: 'proj1', now: NOW })
    expect(listShards(root, 'user')).toHaveLength(1)
    expect(listShards(root, 'feedback')).toHaveLength(1)
    expect(listShards(root, 'project', 'proj1')).toHaveLength(1)
    // 其他项目的看不到
    expect(listShards(root, 'project', 'proj2')).toHaveLength(0)
  })

  it('单条过长被拒绝', () => {
    expect(() => writeShard({ root, type: 'user', content: 'x'.repeat(9000), now: NOW })).toThrow(/太长/)
  })

  it('删除分片后索引自动修正', () => {
    const { shard } = writeShard({ root, type: 'user', content: '会被删掉的记忆', now: NOW })
    expect(readIndex(root)).toContain('会被删掉')
    deleteShard(root, shard.relPath, { now: NOW })
    expect(readIndex(root)).not.toContain('会被删掉')
  })

  it('手工删除文件后重建索引也不残留', () => {
    const { shard } = writeShard({ root, type: 'user', content: '手工删掉测试', now: NOW })
    rmSync(shard.absPath, { force: true })
    rebuildIndex(root, { now: NOW })
    expect(readIndex(root)).not.toContain('手工删掉测试')
  })
})

describe('旧文件迁移', () => {
  it('USER.md 迁移成 user 分片，原文件改名', () => {
    writeFileSync(join(root, 'USER.md'), '# 用户记忆\n\n- 主要做后端', 'utf8')
    const shard = migrateLegacyUserMemory(root, NOW)
    expect(shard).toBeDefined()
    expect(shard?.body).toContain('主要做后端')
    expect(existsSync(join(root, 'USER.md'))).toBe(false)
    expect(existsSync(join(root, 'USER.md.migrated'))).toBe(true)
  })

  it('没有 USER.md 时返回 undefined', () => {
    expect(migrateLegacyUserMemory(root, NOW)).toBeUndefined()
  })

  it('已有 user 分片时不重复迁移', () => {
    writeShard({ root, type: 'user', content: '已有记忆', now: NOW })
    writeFileSync(join(root, 'USER.md'), '旧的', 'utf8')
    expect(migrateLegacyUserMemory(root, NOW)).toBeUndefined()
    expect(existsSync(join(root, 'USER.md'))).toBe(true)
  })
})
