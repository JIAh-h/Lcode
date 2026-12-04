import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  CHAIN_BUDGET_BYTES,
  collectInstructionChain,
  directoryChain,
  findProjectRoot,
  readUserInstructions,
  sliceUtf8,
} from './instructions.ts'

let root: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'lcode-instr-'))
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

function write(rel: string, text: string): void {
  const full = join(root, rel)
  mkdirSync(join(full, '..'), { recursive: true })
  writeFileSync(full, text, 'utf8')
}

describe('目录链', () => {
  it('从根到 cwd 逐层展开', () => {
    // 用 path 拼而不是硬编码分隔符：Windows 上是 \，POSIX 上是 /
    const repo = resolve(sep === '/' ? '/repo' : 'C:\\repo')
    const deep = join(repo, 'packages', 'a', 'src')
    /*
     * `directoryChain` 内部用 `normalizePath` 统一成正斜杠（跨平台一致），
     * 所以断言也按正斜杠比较，而不是平台分隔符。
     */
    const chain = directoryChain(repo, deep)
    const posix = (value: string): string => value.split(sep).join('/')
    expect(chain).toEqual([
      posix(repo),
      posix(join(repo, 'packages')),
      posix(join(repo, 'packages', 'a')),
      posix(join(repo, 'packages', 'a', 'src')),
    ])
  })

  it('cwd 等于根时只有一层', () => {
    const repo = resolve(sep === '/' ? '/repo' : 'C:\\repo')
    const posix = (value: string): string => value.split(sep).join('/')
    expect(directoryChain(repo, repo)).toEqual([posix(repo)])
  })

  it('cwd 越出工作区时只返回根（防止读到工作区外文件）', () => {
    const repo = resolve(sep === '/' ? '/repo' : 'C:\\repo')
    const posix = (value: string): string => value.split(sep).join('/')
    expect(directoryChain(repo, join(repo, '..'))).toEqual([posix(repo)])
    // 前缀撞名但实际在外部：repo-evil 不是 repo 的子目录
    expect(directoryChain(repo, `${repo}evil`)).toEqual([posix(repo)])
  })
})

describe('候选发现与去重', () => {
  it('逐层收集 AGENTS.md 与 CLAUDE.md，按宽泛→具体排序', () => {
    write('AGENTS.md', '# 根指令')
    write('packages/a/AGENTS.md', '# a 包指令')
    const chain = collectInstructionChain({ workspaceRoot: root, cwd: join(root, 'packages/a') })
    expect(chain.files.map((f) => f.relPath)).toEqual(['AGENTS.md', 'packages/a/AGENTS.md'])
  })

  it('内容相同的 CLAUDE.md 被去重', () => {
    write('AGENTS.md', '# 同一份内容')
    write('CLAUDE.md', '# 同一份内容')
    const chain = collectInstructionChain({ workspaceRoot: root })
    expect(chain.files).toHaveLength(1)
    expect(chain.deduped).toHaveLength(1)
  })

  it('去重比较忽略首尾空白', () => {
    write('AGENTS.md', '\n\n# 内容\n\n')
    write('CLAUDE.md', '# 内容')
    const chain = collectInstructionChain({ workspaceRoot: root })
    expect(chain.files).toHaveLength(1)
  })

  it('内容不同则两份都保留', () => {
    write('AGENTS.md', '# 根')
    write('CLAUDE.md', '# 不一样的内容')
    const chain = collectInstructionChain({ workspaceRoot: root })
    expect(chain.files).toHaveLength(2)
    expect(chain.deduped).toHaveLength(0)
  })

  it('去重保留更具体的那份（子目录优先于根）', () => {
    write('AGENTS.md', '# 相同')
    write('packages/a/AGENTS.md', '# 相同')
    const chain = collectInstructionChain({ workspaceRoot: root, cwd: join(root, 'packages/a') })
    expect(chain.files.map((f) => f.relPath)).toEqual(['packages/a/AGENTS.md'])
  })

  it('本地 overlay 也进入候选', () => {
    write('AGENTS.md', '# 基础')
    write('AGENTS.local.md', '# 本地覆盖')
    const chain = collectInstructionChain({ workspaceRoot: root })
    expect(chain.files.map((f) => f.relPath)).toContain('AGENTS.local.md')
  })

  it('空文件与纯空白文件跳过', () => {
    write('AGENTS.md', '   \n\n  ')
    const chain = collectInstructionChain({ workspaceRoot: root })
    expect(chain.files).toHaveLength(0)
  })
})

describe('预算裁剪', () => {
  it('预算充足时全部保留', () => {
    write('AGENTS.md', 'a'.repeat(100))
    write('CLAUDE.md', 'b'.repeat(100))
    const chain = collectInstructionChain({ workspaceRoot: root, budgetBytes: 1000 })
    expect(chain.files).toHaveLength(2)
    expect(chain.overBudget).toBe(false)
  })

  it('超预算时优先保住具体的那份，宽泛的被省略', () => {
    write('AGENTS.md', 'R'.repeat(600))
    write('packages/a/AGENTS.md', 'S'.repeat(600))
    // 预算只够一份
    const chain = collectInstructionChain({
      workspaceRoot: root,
      cwd: join(root, 'packages/a'),
      budgetBytes: 700,
    })
    expect(chain.files.map((f) => f.relPath)).toEqual(['packages/a/AGENTS.md'])
    expect(chain.omitted).toContain('AGENTS.md')
    expect(chain.overBudget).toBe(true)
  })

  it('放不下整份时截断最具体的那份', () => {
    write('packages/a/AGENTS.md', 'S'.repeat(2000))
    const chain = collectInstructionChain({
      workspaceRoot: root,
      cwd: join(root, 'packages/a'),
      budgetBytes: 800,
    })
    expect(chain.files).toHaveLength(1)
    expect(chain.files[0]?.truncated).toBe(true)
    expect(chain.usedBytes).toBeLessThanOrEqual(800)
  })

  it('默认预算与 DSH 一致（64 KiB）', () => {
    expect(CHAIN_BUDGET_BYTES).toBe(65_536)
  })
})

describe('UTF-8 安全截断', () => {
  it('不会切出半个中文', () => {
    const text = '中文字符测试'
    // 每个汉字 3 字节；切 7 字节只能容纳 2 个完整汉字
    const sliced = sliceUtf8(text, 7)
    expect(sliced).toBe('中文')
    expect(Buffer.byteLength(sliced, 'utf8')).toBeLessThanOrEqual(7)
  })

  it('未超限时原样返回', () => {
    expect(sliceUtf8('abc', 100)).toBe('abc')
  })

  it('预算为 0 返回空串', () => {
    expect(sliceUtf8('abc', 0)).toBe('')
  })
})

describe('用户全局指令', () => {
  it('读取 <home>/AGENTS.md', () => {
    writeFileSync(join(root, 'AGENTS.md'), '# 全局指令', 'utf8')
    const found = readUserInstructions(root)
    expect(found?.text).toContain('全局指令')
  })

  it('不存在时返回 undefined', () => {
    expect(readUserInstructions(root)).toBeUndefined()
  })
})

describe('项目根发现', () => {
  it('从子目录向上找到 .git', () => {
    mkdirSync(join(root, '.git'), { recursive: true })
    mkdirSync(join(root, 'packages/a'), { recursive: true })
    expect(findProjectRoot(join(root, 'packages/a'))).toBe(root)
  })

  it('没有 .git 时返回 undefined', () => {
    expect(findProjectRoot(root)).toBeUndefined()
  })
})
