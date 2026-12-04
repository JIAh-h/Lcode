import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { appendMemoryEntry, resolveRememberTarget } from './remember.ts'

let home: string
let workspace: string

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'lcode-remember-home-'))
  workspace = mkdtempSync(join(tmpdir(), 'lcode-remember-ws-'))
})

afterEach(() => {
  rmSync(home, { recursive: true, force: true })
  rmSync(workspace, { recursive: true, force: true })
})

describe('remember 的目标解析', () => {
  const workspaceOf = (id: string): string | undefined => (id === 'has-ws' ? workspace : undefined)

  it('scope=user → <home>/memory/USER.md', () => {
    const target = resolveRememberTarget({ scope: 'user', home, workspaceOf })
    expect('path' in target && target.path.replace(/\\/g, '/')).toMatch(/\/memory\/USER\.md$/)
  })

  it('scope=user-instructions → <home>/AGENTS.md', () => {
    const target = resolveRememberTarget({ scope: 'user-instructions', home, workspaceOf })
    expect('path' in target && target.path.replace(/\\/g, '/')).toMatch(/\/AGENTS\.md$/)
    expect('path' in target && target.path.startsWith(home)).toBe(true)
  })

  it('scope=project → <workspace>/AGENTS.md', () => {
    const target = resolveRememberTarget({ scope: 'project', home, sessionId: 'has-ws', workspaceOf })
    expect('path' in target && target.path.startsWith(workspace)).toBe(true)
    expect('path' in target && target.path.replace(/\\/g, '/')).toMatch(/\/AGENTS\.md$/)
  })

  it('scope=project 但没有工作区 → 明确报错（不猜路径）', () => {
    const target = resolveRememberTarget({ scope: 'project', home, sessionId: 'no-ws', workspaceOf })
    expect('error' in target).toBe(true)
    if ('error' in target) expect(target.error).toContain('没有关联工作区')
  })

  it('scope=project 且没有 sessionId → 同样报错', () => {
    const target = resolveRememberTarget({ scope: 'project', home, workspaceOf })
    expect('error' in target).toBe(true)
  })

  it('三份文件互不重叠', () => {
    const user = resolveRememberTarget({ scope: 'user', home, workspaceOf })
    const instr = resolveRememberTarget({ scope: 'user-instructions', home, workspaceOf })
    const project = resolveRememberTarget({ scope: 'project', home, sessionId: 'has-ws', workspaceOf })
    const paths = [user, instr, project].map((t) => ('path' in t ? t.path : '')).filter((p) => p !== '')
    expect(new Set(paths).size).toBe(3)
  })
})

describe('追加语义', () => {
  it('文件不存在时创建', () => {
    expect(appendMemoryEntry(undefined, '第一条')).toBe('- 第一条\n')
  })

  it('追加到已有内容末尾，不覆盖', () => {
    const result = appendMemoryEntry('# 记忆\n\n## 小节\n- 旧内容', '新内容')
    expect(result).toContain('旧内容')
    expect(result).toContain('- 新内容')
    expect(result.indexOf('旧内容')).toBeLessThan(result.indexOf('新内容'))
  })

  it('多行内容缩进续行，不破坏列表结构', () => {
    const result = appendMemoryEntry('# 标题', '第一行\n第二行')
    expect(result).toContain('- 第一行')
    expect(result).toContain('  第二行')
  })

  it('空内容不改动文件', () => {
    expect(appendMemoryEntry('原有内容', '   ')).toBe('原有内容')
  })

  it('连续追加两次都保留', () => {
    let text: string | undefined
    text = appendMemoryEntry(text, 'A')
    text = appendMemoryEntry(text, 'B')
    expect(text).toContain('- A')
    expect(text).toContain('- B')
  })
})
