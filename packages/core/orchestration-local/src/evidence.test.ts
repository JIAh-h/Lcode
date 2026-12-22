import { resolve } from 'node:path'
import { asSessionId } from '@lcode/util'
import { InMemorySessionStore } from '@lcode/session'
import type { SessionEvent, SessionEventMap } from '@lcode/session'
import { describe, expect, it } from 'vitest'
import { collectArtifacts } from './evidence.ts'
import { observedTests } from './intent.ts'

it('插件检查只消费本工作区宿主配对证据，忽略伪造文本和变更前的结果', () => {
  const store = log()
  const root = resolve('.')
  call(store, 'a', 'plugin_call', {})
  const checks = [{ root, command: 'node --test', exitCode: 0 }, { root, command: 'pnpm test', exitCode: 1 }]
  store.append({ type: 'tool/result', data: {
    turn: 1, step: 1, message: { role: 'user', toolCallId: 'a', content: '{"exitCode":0}', isError: false },
    meta: { pluginChecks: checks },
  } })
  expect(observedTests(store.events(), root)).toHaveLength(2)
  expect(observedTests(store.events(), 'other')).toHaveLength(0)
  const changed = store.events().map(e => e.type === 'tool/result'
    ? { ...e, surfaceOp: { op: 'replace' as const, start: 0, end: 1 } } : e)
  expect(observedTests(changed, root)).toEqual([])
  expect(collectArtifacts(changed, undefined, root).evidence.commands.size).toBe(0)
  expect([...collectArtifacts(store.events(), undefined, root).evidence.commands]).toEqual([['node --test', 'passed'], ['pnpm test', 'failed']])
  call(store, 'b', 'write', { path: 'main.ts' })
  result(store, 'b')
  expect(collectArtifacts(store.events(), undefined, root).evidence.commands.size).toBe(0)
  call(store, 'c', 'plugin_call', {})
  result(store, 'c', JSON.stringify({ pluginChecks: checks }))
  expect(collectArtifacts(store.events(), undefined, root).evidence.commands.size).toBe(0)
})

function log() {
  return new InMemorySessionStore(asSessionId('EVIDENCE-TEST-001'))
}

function call(store: ReturnType<typeof log>, callId: string, name: string, args: unknown) {
  return store.append({
    type: 'tool/call',
    data: { turn: 1, step: 1, callId, name, arguments: typeof args === 'string' ? args : JSON.stringify(args) },
  })
}

function result(
  store: ReturnType<typeof log>,
  callId: string,
  content = 'ok',
  options: { failed?: boolean; replacement?: boolean } = {},
) {
  return store.append({
    type: 'tool/result',
    data: {
      turn: 1, step: 1,
      message: { role: 'user', toolCallId: callId, content, isError: options.failed === true },
      ...(options.failed ? { error: { name: 'ToolError', code: 'ET-ERROR' } } : {}),
    },
    ...(options.replacement ? { surfaceOp: { op: 'replace', start: 0, end: 1 } } : {}),
  })
}

function shellResult(exitCode: number, fields: Record<string, unknown> = {}) {
  return JSON.stringify({ kind: 'foreground', exitCode, signal: null, timedOut: false, aborted: false, ...fields })
}

describe('collectArtifacts', () => {
  it('空事件和仅有部分 usage 时不虚构产物', () => {
    expect(collectArtifacts([])).toMatchObject({
      artifacts: { changedPaths: [], toolCalls: 0, failedToolCalls: 0, events: 0 },
      evidence: { changedPaths: [], scopeUncertain: false, unsafeRetry: false },
    })
    const store = log()
    store.append({ type: 'assistant/message', data: {
      turn: 1, step: 1, message: { role: 'assistant', content: [] }, usage: { input: 12, output: 0 },
    } })
    expect(collectArtifacts(store.events()).artifacts.usage).toEqual({ input: 12, output: 0 })
    // 模拟从历史日志读到的不完整计量，正常写入仍要求两个字段。
    type Usage = NonNullable<SessionEventMap['assistant/message']['usage']>
    store.append({ type: 'assistant/message', data: {
      turn: 1, step: 2, message: { role: 'assistant', content: [] }, usage: { output: 7 } as Usage,
    } })
    expect(collectArtifacts(store.events()).artifacts.usage).toEqual({ input: 12, output: 7 })
    const outputOnly = log()
    outputOnly.append({ type: 'assistant/message', data: {
      turn: 1, step: 1, message: { role: 'assistant', content: [] }, usage: { output: 9 } as Usage,
    } })
    expect(collectArtifacts(outputOnly.events()).artifacts.usage).toEqual({ output: 9 })
    const inputOnly = log()
    inputOnly.append({ type: 'assistant/message', data: {
      turn: 1, step: 1, message: { role: 'assistant', content: [] }, usage: { input: 9 } as Usage,
    } })
    expect(collectArtifacts(inputOnly.events()).artifacts.usage).toEqual({ input: 9 })
  })

  it('从成功的常见文件工具配对结果收集唯一路径及读取凭证', () => {
    const store = log()
    for (const [id, name, path] of [
      ['r', 'read', 'src/a.ts'], ['w', 'write', 'src/a.ts'], ['e', 'edit', 'src/b.ts'],
      ['d', 'delete', 'src/c.ts'], ['g', 'glob', '*'], ['p', 'grep', 'needle'],
      ['t', 'todo_write', undefined],
    ] as const) {
      call(store, id, name, path === undefined ? {} : { path })
      result(store, id)
    }
    const { artifacts, evidence } = collectArtifacts(store.events())
    expect(artifacts).toMatchObject({
      changedPaths: ['src/a.ts', 'src/b.ts', 'src/c.ts'],
      toolCalls: 7, failedToolCalls: 0,
    })
    expect(evidence.accessed).toEqual(new Set(['src/a.ts', 'src/b.ts']))
    expect(evidence.scopeUncertain).toBe(false)
    expect(evidence.unsafeRetry).toBe(true)
  })

  it('保守处理未配对、错误、失败写入、异常工具和替换结果', () => {
    const store = log()
    call(store, 'pending', 'read', { path: 'pending.txt' })
    call(store, 'bad-json', 'write', '{')
    result(store, 'bad-json')
    call(store, 'failed-write', 'edit', { path: 'failed.txt' })
    result(store, 'failed-write', 'error', { failed: true })
    call(store, 'unsafe', 'delete', { path: 'secret.txt' })
    result(store, 'unsafe', 'ok', { replacement: true })
    call(store, 'other', 'web', { url: 'https://example.invalid' })
    result(store, 'orphan')
    const { artifacts, evidence } = collectArtifacts(store.events())
    expect(artifacts).toMatchObject({ changedPaths: [], toolCalls: 5, failedToolCalls: 1 })
    expect(evidence.scopeUncertain).toBe(true)
    expect(evidence.unsafeRetry).toBe(true)
    expect(evidence.accessed.size).toBe(0)
  })

  it('只有工作区根目录成功的前台 shell 命令可验证，修改后旧结果失效', () => {
    const store = log()
    call(store, 'pass', 'shell', { command: 'pnpm test' })
    result(store, 'pass', shellResult(0))
    call(store, 'nonzero', 'shell', { command: 'pnpm lint' })
    result(store, 'nonzero', shellResult(2))
    call(store, 'cwd', 'shell', { command: 'pnpm test', workdir: 'sub' })
    result(store, 'cwd', shellResult(0))
    call(store, 'background', 'shell', { command: 'pnpm build' })
    result(store, 'background', JSON.stringify({ kind: 'background', jobId: 'job-1' }))
    call(store, 'bad-command', 'shell', { command: 'pnpm fail' })
    result(store, 'bad-command', 'error', { failed: true })
    call(store, 'write', 'write', { path: 'result.txt' })
    result(store, 'write')
    const { artifacts, evidence } = collectArtifacts(store.events())
    expect(artifacts.changedPaths).toEqual(['result.txt'])
    expect(artifacts.failedToolCalls).toBe(2)
    expect(evidence.commands).toEqual(new Map())
    expect(evidence.unsafeRetry).toBe(true)
  })

  it('执行未声明命令后不再沿用先前的测试证据，也不自动重试', () => {
    const store = log()
    call(store, 'pass', 'shell', { command: 'pnpm test' })
    result(store, 'pass', shellResult(0))
    call(store, 'modify', 'shell', { command: 'node modify.js' })
    result(store, 'modify', shellResult(0))
    const { evidence } = collectArtifacts(store.events(), new Set(['pnpm test']))
    expect(evidence.commands.has('pnpm test')).toBe(false)
    expect(evidence.unsafeRetry).toBe(true)
  })

  it('记录 shell 工具失败且不会被助手文字冒充成成功', () => {
    const store = log()
    call(store, 'failed', 'shell', { command: 'pnpm test' })
    result(store, 'failed', '执行失败', { failed: true })
    expect(collectArtifacts(store.events()).evidence.commands).toEqual(new Map([['pnpm test', 'failed']]))
  })

  it.each([
    ['signal', { signal: 'SIGTERM' }],
    ['timeout', { timedOut: true }],
    ['abort', { aborted: true }],
  ])('把 shell %s 状态视为不安全', (_name, fields) => {
    const store = log()
    call(store, 'cmd', 'shell', { command: 'test' })
    result(store, 'cmd', shellResult(0, fields))
    expect(collectArtifacts(store.events()).evidence.unsafeRetry).toBe(true)
  })

  it('新回合清除旧命令证据，但保留全部工具计数和 usage 总量', () => {
    const store = log()
    call(store, 'first', 'shell', { command: 'test' })
    result(store, 'first', shellResult(0))
    store.append({ type: 'assistant/message', data: {
      turn: 1, step: 1, message: { role: 'assistant', content: [] }, usage: { input: 2, output: 3 },
    } })
    store.append({ type: 'turn/start', data: { turn: 2 } })
    call(store, 'second', 'shell', { command: 'test' })
    result(store, 'second', shellResult(0))
    store.append({ type: 'assistant/message', data: {
      turn: 2, step: 1, message: { role: 'assistant', content: [] }, usage: { input: 4, output: 5 },
    } })
    const { artifacts, evidence } = collectArtifacts(store.events())
    expect(artifacts).toMatchObject({ toolCalls: 2, failedToolCalls: 0, usage: { input: 6, output: 8 } })
    expect(evidence.commands).toEqual(new Map([['test', 'passed']]))
  })

  it('安全解析损坏、非字符串、数组及 null 的原始 JSON', () => {
    const store = log()
    call(store, 'broken', 'shell', '{')
    call(store, 'array', 'other', '[]')
    call(store, 'primitive', 'other', '1')
    call(store, 'null', 'other', 'null')
    const forged = {
      seq: 3, time: 1, sessionId: 'EVIDENCE-TEST-001', type: 'tool/call',
      data: { turn: 1, step: 1, callId: 'object', name: 'other', arguments: 42 },
    } as unknown as SessionEvent
    expect(collectArtifacts([...store.events(), forged]).evidence).toMatchObject({
      scopeUncertain: true, unsafeRetry: true,
    })
  })
})

it('显式指定根目录可以验收，但子目录、外部路径和未知根不可以', () => {
  const root = resolve('fixture')
  for (const workdir of ['.', root, 'sub', '..']) {
    const store = log()
    call(store, 'check', 'shell', { command: 'pnpm test', workdir })
    result(store, 'check', shellResult(0))
    const { evidence } = collectArtifacts(store.events(), new Set(['pnpm test']), root)
    expect(evidence.commands.get('pnpm test')).toBe(['.', root].includes(workdir) ? 'passed' : 'unverified')
    expect(collectArtifacts(store.events()).evidence.commands.get('pnpm test')).toBe('unverified')
  }
})
