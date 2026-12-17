import { mkdtemp, mkdir, rm, writeFile, link } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { FileHandle } from 'node:fs/promises'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { WorkerCheck, WorkerDispatchInput } from '@lcode/orchestration'

const fs = vi.hoisted(() => ({
  open: undefined as undefined | ((...args: unknown[]) => Promise<unknown>),
  lstat: undefined as undefined | ((...args: unknown[]) => Promise<unknown>),
  realOpen: undefined as undefined | ((path: string, flags: string) => Promise<FileHandle>),
  realLstat: undefined as undefined | ((...args: unknown[]) => Promise<unknown>),
}))
vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  fs.realOpen = actual.open as (path: string, flags: string) => Promise<FileHandle>
  fs.realLstat = actual.lstat as (...args: unknown[]) => Promise<unknown>
  return {
    ...actual,
    open: (...args: unknown[]) => fs.open ? fs.open(...args) : actual.open(...args as [string, string]),
    lstat: (...args: unknown[]) => fs.lstat ? fs.lstat(...args) : actual.lstat(...args as [string]),
  }
})

import { captureBaseline, checksFor, verifyChecks } from './acceptance.ts'

let root: string
const evidence = (overrides: Partial<{ changedPaths: readonly string[]; accessed: ReadonlySet<string>; commands: ReadonlyMap<string, 'passed'|'failed'|'unverified'> }> = {}) => ({
  changedPaths: [], accessed: new Set<string>(), commands: new Map<string, 'passed'|'failed'|'unverified'>(), ...overrides,
})
const input = (value: Record<string, unknown>) => value as unknown as WorkerDispatchInput

beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'lcode-acceptance-')); fs.open = undefined; fs.lstat = undefined })
afterEach(async () => { fs.open = undefined; fs.lstat = undefined; await rm(root, { recursive: true, force: true }) })

describe('checksFor', () => {
  it('把旧文件存在判据转换成检查，忽略不支持的自然语言', () => {
    expect(checksFor(input({ doneWhen: ' out.txt exists on disk ' }))).toEqual([{ kind: 'fileExists', path: 'out.txt' }])
    expect(checksFor(input({ doneWhen: 'all tests pass' }))).toEqual([])
    expect(checksFor(input({}))).toEqual([])
  })

  it('校验每类显式条件以及数量、格式和字段上限', () => {
    expect(checksFor(input({ checks: [
      { kind: 'commandSucceeded', command: 'pnpm test' },
      { kind: 'fileExists', path: 'a' }, { kind: 'fileChanged', path: 'b' },
      { kind: 'fileContains', path: 'c', text: 'needle' },
    ] }))).toHaveLength(4)
    for (const checks of [Array(13).fill({ kind: 'fileExists', path: 'a' }), {}, [null], [{ kind: 'commandSucceeded', command: ' ' }], [{ kind: 'fileContains', path: 'x', text: '' }], [{ kind: 'what', path: 'x' }], [{ kind: 'fileExists', path: 'x'.repeat(1025) }]]) {
      expect(() => checksFor(input({ checks }))).toThrow()
    }
  })
})

describe('文件验收', () => {
  it('按路径段检查文件操作范围，不采信缺少完整证据的结论', async () => {
    const scope = async (path: string, changedPaths: string[], scopeUncertain = false) =>
      (await verifyChecks(root, checksFor(input({ checks: [{ kind: 'changesWithin', path }] })),
        new Map(), { ...evidence({ changedPaths }), scopeUncertain })).status
    expect(await scope('src', ['src/a', 'src/b'])).toBe('passed')
    expect(await scope('src', ['src-other/a'])).toBe('failed')
    expect(await scope('../', ['src/a'])).toBe('unverified')
    expect(await scope('src', [])).toBe('unverified')
    expect(await scope('src', ['src/a'], true)).toBe('unverified')
  })
  it('记录新文件、已有文件摘要，未指定 root 或无变更检查时为空', async () => {
    await writeFile(join(root, 'old.txt'), 'old')
    const check: WorkerCheck = { kind: 'fileChanged', path: 'old.txt' }
    expect(await captureBaseline(undefined, [check])).toEqual(new Map())
    expect(await captureBaseline(root, [{ kind: 'fileExists', path: 'old.txt' }])).toEqual(new Map())
    expect(await captureBaseline(root, [{ kind: 'fileChanged', path: 'new.txt' }])).toEqual(new Map([['new.txt', 'missing']]))
    expect((await captureBaseline(root, [check])).get('old.txt')).toMatch(/^[a-f\d]{64}$/)
  })

  it('验证存在、内容、变更和路径记录要求', async () => {
    await writeFile(join(root, 'out.txt'), 'new content')
    const checks: WorkerCheck[] = [
      { kind: 'fileExists', path: 'out.txt' },
      { kind: 'fileContains', path: 'out.txt', text: 'content' },
      { kind: 'fileChanged', path: 'out.txt' },
    ]
    const passed = await verifyChecks(root, checks, new Map([['out.txt', 'old-digest']]), evidence({
      accessed: new Set(['out.txt']), changedPaths: ['out.txt'],
    }))
    expect(passed.status).toBe('passed')
    expect((await verifyChecks(root, [{ kind: 'fileExists', path: 'missing' }], new Map(), evidence())).status).toBe('failed')
    expect((await verifyChecks(root, [{ kind: 'fileContains', path: 'out.txt', text: 'absent' }], new Map(), evidence({ accessed: new Set(['out.txt']) }))).status).toBe('failed')
    expect((await verifyChecks(root, [{ kind: 'fileChanged', path: 'out.txt' }], new Map(), evidence())).reasons).toContain('第 1 项缺少成功的文件操作记录')
    expect((await verifyChecks(root, [{ kind: 'fileChanged', path: 'out.txt' }], new Map(), evidence({ changedPaths: ['out.txt'] }))).reasons).toContain('第 1 项缺少变更前的文件摘要')
    const same = await captureBaseline(root, [{ kind: 'fileChanged', path: 'out.txt' }])
    expect((await verifyChecks(root, [{ kind: 'fileChanged', path: 'out.txt' }], same, evidence({ changedPaths: ['out.txt'] }))).status).toBe('failed')
    expect((await verifyChecks(undefined, [{ kind: 'fileExists', path: 'out.txt' }], new Map(), evidence())).status).toBe('unverified')
    expect((await verifyChecks(root, [], new Map(), evidence())).status).toBe('unverified')
  })

  it('拒绝越界路径、链接、非普通文件、硬链接及过大的文件', async () => {
    await mkdir(join(root, 'dir'))
    await writeFile(join(root, 'target'), 'safe')
    await link(join(root, 'target'), join(root, 'hardlink'))
    await writeFile(join(root, 'large'), Buffer.alloc(2 * 1024 * 1024 + 1))
    fs.lstat = async (...args) => {
      const path = String(args[0])
      if (path.endsWith('/link')) return { isSymbolicLink: () => true }
      return fs.realLstat!(...args)
    }
    for (const path of ['../escape', 'C:/outside', 'link', 'hardlink', 'large']) {
      const result = await verifyChecks(root, [{ kind: 'fileContains', path, text: 'x' }], new Map(), evidence({ accessed: new Set([path]) }))
      expect(result.status).toBe('unverified')
    }
    expect((await verifyChecks(root, [{ kind: 'fileContains', path: 'dir', text: 'x' }], new Map(), evidence({ accessed: new Set(['dir']) }))).status).toBe('failed')
    expect((await verifyChecks(root, [{ kind: 'fileExists', path: '../escape' }], new Map(), evidence())).status).toBe('unverified')
    await expect(verifyChecks(root, [{ kind: 'fileExists', path: 'missing' }], new Map(), evidence())).resolves.toMatchObject({ status: 'failed' })
  })

  it('遇到文件替换和短读时将内容检查标记为未知', async () => {
    await writeFile(join(root, 'file'), 'text')
    const check: WorkerCheck = { kind: 'fileContains', path: 'file', text: 'text' }
    fs.open = async (...args) => {
      const handle = await fs.realOpen!(String(args[0]), String(args[1]))
      return { stat: async () => ({ ...(await handle.stat()), ino: 999999 }), read: (...a: unknown[]) => handle.read(...a as []), close: () => handle.close() }
    }
    expect((await verifyChecks(root, [check], new Map(), evidence({ accessed: new Set(['file']) }))).status).toBe('unverified')
    fs.open = async (...args) => {
      const handle = await fs.realOpen!(String(args[0]), String(args[1]))
      return { stat: () => handle.stat(), read: async (...a: unknown[]) => { await handle.read(...a as []); return { bytesRead: 0 } }, close: () => handle.close() }
    }
    expect((await verifyChecks(root, [check], new Map(), evidence({ accessed: new Set(['file']) }))).status).toBe('unverified')
    fs.open = undefined
  })

  it('文件读取竞态按不存在或不可安全访问处理', async () => {
    await writeFile(join(root, 'vanishing'), 'x')
    const check: WorkerCheck = { kind: 'fileExists', path: 'vanishing' }
    fs.lstat = async (...args) => {
      if (String(args[0]).endsWith('vanishing')) throw Object.assign(new Error('gone'), { code: 'ENOENT' })
      return fs.realLstat!(...args)
    }
    expect((await verifyChecks(root, [check], new Map(), evidence())).status).toBe('failed')
    fs.lstat = async (...args) => {
      if (String(args[0]).endsWith('vanishing')) throw Object.assign(new Error('denied'), { code: 'EACCES' })
      return fs.realLstat!(...args)
    }
    expect((await verifyChecks(root, [{ kind: 'fileContains', path: 'vanishing', text: 'x' }], new Map(), evidence({ accessed: new Set(['vanishing']) }))).status).toBe('unverified')
  })
})

describe('命令验收', () => {
  it('区分退出失败、缺少证据、显式未验证和成功', async () => {
    const check: WorkerCheck = { kind: 'commandSucceeded', command: 'pnpm test' }
    expect((await verifyChecks(root, [check], new Map(), evidence({ commands: new Map([['pnpm test', 'failed']]) }))).status).toBe('failed')
    expect((await verifyChecks(root, [check], new Map(), evidence())).status).toBe('failed')
    expect((await verifyChecks(root, [check], new Map(), evidence({ commands: new Map([['pnpm test', 'unverified']]) }))).status).toBe('unverified')
    expect((await verifyChecks(root, [check], new Map(), evidence({ commands: new Map([['pnpm test', 'passed']]) }))).status).toBe('passed')
  })
})
