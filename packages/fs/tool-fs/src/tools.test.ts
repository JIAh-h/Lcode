import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { InMemoryToolRegistry } from '@lcode/tools'
import type { ToolActionIntent, ToolCall } from '@lcode/tools'
import { createContext } from '@lcode/context'
import { createFsMutationAuthority, createLocalFs } from '@lcode/fs-local'
import { createFsTools } from './tools.ts'

/**
 * 文件工具族验收（21 §3.1–3.5；04 §5.3 的 M-TOOL-01..03）。
 *
 * 走**真实的注册表**（而不是直接调工具函数）：`describeAction` → `pre-execute` →
 * 执行 这条链是工具契约的一部分，绕过它测就测不到"策略层能不能看到意图"。
 */

let root = ''
let ctx: ReturnType<typeof createContext>
let tools: InMemoryToolRegistry

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'lcode-tfs-'))
  ctx = createContext()
  tools = new InMemoryToolRegistry(ctx)
  for (const t of createFsTools({ fs: createLocalFs({ workspaceRoot: root }), workspaceRoot: root })) {
    tools.register(t)
  }
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

const call = (name: string, args: unknown): ToolCall => ({ callId: 'c1', name, arguments: JSON.stringify(args) })
const run = (name: string, args: unknown): ReturnType<InMemoryToolRegistry['execute']> =>
  tools.execute(call(name, args), { signal: new AbortController().signal })

describe('工具清单', () => {
  it('注册了六个文件工具（含 delete：模型收尾清理临时产物要用）', () => {
    expect(tools.schemas().map((s) => s.name).sort()).toEqual(['delete', 'edit', 'glob', 'grep', 'read', 'write'])
  })

  it('每个工具都有 description 与 inputSchema（模型靠它决定怎么调）', () => {
    for (const s of tools.schemas()) {
      expect(s.description.length, s.name).toBeGreaterThan(10)
      expect(s.inputSchema.type).toBe('object')
    }
  })
})

describe('read', () => {
  it('返回带行号的窗口', async () => {
    await run('write', { path: 'a.ts', content: 'l1\nl2\nl3\n' })
    const r = await run('read', { path: 'a.ts' })
    expect(r.ok).toBe(true)
    expect(r.value).toMatchObject({
      offset: 1,
      totalLines: 3,
      truncated: false,
      lines: [
        { number: 1, text: 'l1' },
        { number: 2, text: 'l2' },
        { number: 3, text: 'l3' },
      ],
    })
  })

  it('缺 path → ET-INVALID_ARGS（结构化错误，会话继续）', async () => {
    const r = await run('read', {})
    expect(r).toMatchObject({ ok: false, error: { code: 'ET-INVALID_ARGS' } })
  })

  it('参数不是合法 JSON → ET-INVALID_ARGS（不是崩）', async () => {
    const r = await tools.execute({ callId: 'c', name: 'read', arguments: '{坏' }, { signal: new AbortController().signal })
    expect(r).toMatchObject({ ok: false, error: { code: 'ET-INVALID_ARGS' } })
  })

  it('未知工具名 → ET-UNKNOWN_TOOL，且不中断（M-TOOL-07）', async () => {
    const r = await run('definitely_not_a_tool', {})
    expect(r).toMatchObject({ ok: false, error: { code: 'ET-UNKNOWN_TOOL' } })
  })

  it('同一会话可通过 read 取回 spill locator，普通文件系统不参与解析', async () => {
    const virtual = new InMemoryToolRegistry(ctx)
    const locator = 'lcode://spill/11111111-1111-1111-1111-111111111111'
    for (const tool of createFsTools({
      fs: createLocalFs({ workspaceRoot: root }),
      workspaceRoot: root,
      spill: {
        async read(input) {
          expect(input).toMatchObject({ sessionId: 's1', locator })
          return { text: 'first\nsecond', totalLines: 3, truncated: true }
        },
      },
    })) virtual.register(tool)
    const result = await virtual.execute(call('read', { path: locator }), { signal: new AbortController().signal, scope: { sessionId: 's1' } })
    expect(result).toMatchObject({ ok: true, value: { path: locator, lines: [{ number: 1, text: 'first' }, { number: 2, text: 'second' }], totalLines: 3, truncated: true } })
  })
})

describe('describeAction：策略层拿得到意图', () => {
  it('read / write / edit 申报路径与读写模式', async () => {
    const seen: ToolActionIntent[] = []
    ctx.on('tools/pre-execute', (payload) => {
      if (payload.intent !== undefined) seen.push(payload.intent)
    })

    await run('write', { path: 'src/a.ts', content: 'x' })
    await run('read', { path: 'src/a.ts' })
    await run('edit', { path: 'src/a.ts', old: 'x', new: 'y' })

    expect(seen.map((i) => i.paths?.[0])).toEqual([
      { path: 'src/a.ts', mode: 'write' },
      { path: 'src/a.ts', mode: 'read' },
      { path: 'src/a.ts', mode: 'write' },
    ])
    // 摘要要人能看懂，不是 JSON dump
    expect(seen[0]!.summary).toBe('写入 src/a.ts')
  })

  it('只列根目录时不递归，指定文件可直接搜索，起点错误传到模型侧', async () => {
    mkdirSync(join(root, 'src'))
    writeFileSync(join(root, 'src/a.ts'), 'const answer = 42')
    const listing = await run('glob', { pattern: '*' })
    expect(listing.value).toMatchObject({ total: 1, paths: [expect.stringMatching(/\/src$/)] })
    expect((await run('glob', { pattern: '**/*.ts' })).value).toMatchObject({ paths: ['src/a.ts'] })
    expect((await run('grep', { pattern: 'answer', path: 'src/a.ts' })).value).toMatchObject({ total: 1 })
    expect((await run('glob', { pattern: '*', path: 'src/a.ts' })).value).toMatchObject({ paths: ['src/a.ts'] })
    expect(await run('glob', { pattern: '*', path: 'missing' })).toMatchObject({
      ok: false, meta: { diagnostic: expect.stringContaining('路径不存在') },
    })
  })

  it('glob / grep 申报读取起点，未设置工作区时同样经过策略', async () => {
    const intents: unknown[] = []
    ctx.on('tools/pre-execute', (payload: { intent?: unknown }) => {
      intents.push(payload.intent)
    })
    await run('glob', { pattern: '**/*.ts' })
    await run('grep', { pattern: 'example', path: root })
    expect(intents).toMatchObject([
      { paths: [{ path: '.', mode: 'read' }] },
      { paths: [{ path: root, mode: 'read' }] },
    ])
  })
})

describe('edit：不唯一时报错，且**告诉模型出现几次**', () => {
  it('唯一匹配成功', async () => {
    await run('write', { path: 'a.ts', content: 'const a = 1\n' })
    const r = await run('edit', { path: 'a.ts', old: 'const a = 1', new: 'const a = 42' })
    expect(r.ok).toBe(true)
    expect(r.value).toMatchObject({ applied: 1 })
  })

  it('多处匹配 → 失败，诊断里带上出现次数（模型据此补上下文）', async () => {
    await run('write', { path: 'a.ts', content: 'x\nx\nx\n' })
    const r = await run('edit', { path: 'a.ts', old: 'x', new: 'y' })
    expect(r.ok).toBe(false)
    // 次数在 diagnostic 里——模型看不到文件，这是它唯一的线索
    expect(JSON.stringify(r.meta)).toContain('3')
  })
})

describe('失败永不终结轮：一律是 result 不是异常（08 §4.4）', () => {
  it('读不存在的文件 → ok:false + 错误码，不抛', async () => {
    const r = await run('read', { path: 'nope.ts' })
    expect(r.ok).toBe(false)
    expect(r.error?.code).toBe('ET-ERROR')
  })
})

describe('pre-execute 可以拒掉（策略层的接缝）', () => {
  it('处理器填 deny → 工具不执行，返回 ET-DENIED', async () => {
    let executed = false
    tools.register({
      name: 'spy',
      description: '记账用',
      inputSchema: { type: 'object', properties: {} },
      execute: () => {
        executed = true
        return { ran: true }
      },
    })
    // 只拒那个叫 spy 的工具，其余放行
    ctx.on('tools/pre-execute', (payload: { call: ToolCall; deny?: string }) => {
      if (payload.call.name === 'spy') payload.deny = '策略拒绝'
    })
    const r = await run('spy', {})
    expect(r).toMatchObject({ ok: false, error: { code: 'ET-DENIED' } })
    // **没有执行**：拒绝必须真的拦住副作用，而不只是回一个错误
    expect(executed).toBe(false)
  })
})

describe('P5-00：写工具透传调用身份', () => {
  it('带 broker 时，write 使用当前 sessionId/callId 的许可', async () => {
    const authority = createFsMutationAuthority()
    const guarded = new InMemoryToolRegistry(ctx)
    for (const tool of createFsTools({ fs: createLocalFs({ workspaceRoot: root, mutationAuthority: authority }), workspaceRoot: root })) {
      guarded.register(tool)
    }
    authority.grant({ sessionId: 'session-a', callId: 'write-a', paths: [join(root, 'allowed.txt')] })
    const result = await guarded.execute(
      { callId: 'write-a', name: 'write', arguments: JSON.stringify({ path: 'allowed.txt', content: 'done' }) },
      { signal: new AbortController().signal, scope: { sessionId: 'session-a' } },
    )
    expect(result.ok).toBe(true)
  })

  it('没有同次许可时，工具不会绕过 guarded Provider', async () => {
    const authority = createFsMutationAuthority()
    const guarded = new InMemoryToolRegistry(ctx)
    for (const tool of createFsTools({ fs: createLocalFs({ workspaceRoot: root, mutationAuthority: authority }), workspaceRoot: root })) {
      guarded.register(tool)
    }
    const result = await guarded.execute(
      { callId: 'write-b', name: 'write', arguments: JSON.stringify({ path: 'blocked.txt', content: 'blocked' }) },
      { signal: new AbortController().signal, scope: { sessionId: 'session-a' } },
    )
    expect(result).toMatchObject({ ok: false, error: { code: 'ET-DENIED' } })
  })
})

describe('delete 的产物卡片策略', () => {
  /*
   * 用户要求的行为：本轮新建又删掉的临时文件**不显示**在产物卡片里
   * （它本来是净效果为零的探针）；删掉任务开始前就存在的文件才显示。
   */
  it('删本轮新建的临时文件：changes 为空，不打扰用户', async () => {
    const scope = { sessionId: 'session-del' }
    /*
     * turnStartedAt 必须**早于**文件创建：它语义上是"本轮开始时刻"，
     * 而文件是本轮中途写的。取删除时的 Date.now() 会让 mtime 落在它之前，
     * 于是被判成"删除已有文件"——这正是这条用例最初失败的原因（时序不确定）。
     */
    const turnStartedAt = Date.now() - 60_000
    await tools.execute(
      { callId: 'w1', name: 'write', arguments: JSON.stringify({ path: 'probe.txt', content: 'x' }) },
      { signal: new AbortController().signal, scope },
    )
    const r = await tools.execute(
      { callId: 'd1', name: 'delete', arguments: JSON.stringify({ path: 'probe.txt' }) },
      { signal: new AbortController().signal, scope: { ...scope, turnStartedAt } },
    )
    expect(r.ok).toBe(true)
    expect((r.value as { preexisting?: boolean }).preexisting).toBe(false)
    expect((r.meta as { changes?: readonly unknown[] }).changes).toEqual([])
  })

  it('删本轮之前就存在的文件：changes 里出现 delete 记录', async () => {
    const scope = { sessionId: 'session-del-old' }
    await tools.execute(
      { callId: 'w1', name: 'write', arguments: JSON.stringify({ path: 'legacy.txt', content: 'x' }) },
      { signal: new AbortController().signal, scope },
    )
    // turnStartedAt 设为未来 ⇒ 文件必然"更旧"，应当被判定为删除已有文件
    const r = await tools.execute(
      { callId: 'd1', name: 'delete', arguments: JSON.stringify({ path: 'legacy.txt' }) },
      { signal: new AbortController().signal, scope: { ...scope, turnStartedAt: Date.now() + 60_000 } },
    )
    expect(r.ok).toBe(true)
    expect((r.value as { preexisting?: boolean }).preexisting).toBe(true)
    expect((r.meta as { changes?: readonly { kind?: string }[] }).changes?.[0]?.kind).toBe('delete')
  })
})
