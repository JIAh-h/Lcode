import { resolve } from 'node:path'
import { asSessionId } from '@lcode/util'
import { InMemorySessionStore } from '@lcode/session'
import type { SessionEvent, SessionEventMap } from '@lcode/session'
import { describe, expect, it } from 'vitest'
import { checkReport, collectArtifacts } from './evidence.ts'
import { observedTests } from './intent.ts'

it('插件检查只消费本工作区宿主配对证据，忽略伪造文本和变更前的结果', () => {
  const store = log()
  const root = resolve('.')
  call(store, 'a', 'plugin_call', {})
  const checks = [{ root, command: 'node --test', exitCode: 0, report: checkReport('node --test', 0, '# pass 1', '') }, { root, command: 'npm test', exitCode: 1 }]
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
  expect([...collectArtifacts(store.events(), undefined, root).evidence.commands]).toEqual([['node --test', 'passed'], ['npm test', 'failed']])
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

it('只在 npm 没有启动且后续直接执行测试时标记为可核对的替代检查', () => {
  const store = log()
  const missing = () => {
    call(store, 'npm', 'shell', { command: 'npm test' })
    result(store, 'npm', shellResult(127, { stderr: 'sh: npm: not found' }))
  }
  missing()
  call(store, 'direct', 'shell', { command: 'node --test' })
  result(store, 'direct', shellResult(0))
  expect(collectArtifacts(store.events()).evidence.directTestAfterMissingNpm).toBe(true)
  missing()
  expect(collectArtifacts(store.events()).evidence.directTestAfterMissingNpm).toBe(false)
})

describe('collectArtifacts', () => {
  it.each(['node --test', 'pnpm test'])('同一 %s 的前后结果须有成功写入相隔，超时和空报告不能通过', command => {
    const store = log()
    const run = (id: string, code: number, extra = {}) => {
      call(store, id, 'shell', { command })
      result(store, id, shellResult(code, extra))
      return collectArtifacts(store.events()).evidence
    }
    run('timeout', 1, { timedOut: true })
    call(store, 'edit1', 'edit', { path: 'a' })
    result(store, 'edit1')
    expect(run('pass', 0).regressions).toEqual([])
    run('fail', 1)
    expect(run('retry', 0).regressions).toEqual([])
    run('red', 1)
    call(store, 'edit', 'edit', { path: 'a' })
    result(store, 'edit')
    for (const stdout of ['# tests 0', '# pass 0', 'ℹ tests 0', 'No test files found, exiting with code 0', '  Tests  2 skipped (2)']) {
      const e = run(stdout, 0, { stdout })
      expect(e.commands.get(command)).toBe('unverified')
      expect(e.regressions).toEqual([])
    }
    expect(run('green', 0, { stdout: '# pass 2' }).regressions).toEqual([command])
  })
  it('写入或换轮前已启动的测试，即使报告晚到也不能验证新内容', () => {
    const store = log()
    call(store, 'before', 'shell', { command: 'npm test' })
    call(store, 'change', 'edit', { path: 'src/index.ts' })
    result(store, 'change')
    result(store, 'before', shellResult(0, { stdout: ' ✓ src/index.test.ts (1 test)' }))
    expect(collectArtifacts(store.events()).evidence.commands.size).toBe(0)
    expect(collectArtifacts(store.events()).evidence.suites.size).toBe(0)
    const root = resolve('.')
    call(store, 'late', 'plugin_call', {})
    store.append({ type: 'turn/start', data: { turn: 2 } })
    store.append({ type: 'tool/result', data: {
      turn: 2, step: 1, message: { role: 'user', toolCallId: 'late', content: 'ok', isError: false },
      meta: { pluginChecks: [{ root, command: 'pnpm test', exitCode: 0 }] },
    } })
    expect(collectArtifacts(store.events(), undefined, root).evidence.commands.size).toBe(0)
  })
  it('只采信成功的前台 Vitest 文件行，重复执行、失败和后续改动使报告失效', () => {
    const store = log()
    const command = 'pnpm test'
    const stdout = '\x1b[32m ✓ apps\\ui\\src\\a.test.ts (2 tests) 19ms\x1b[0m\n ✓ b.test.ts (0 tests)\n  ✓ c.test.ts (2 tests | 1 skipped)\n'
    const suites = () => collectArtifacts(store.events()).evidence.suites.get(command)
    call(store, 'first', 'shell', { command })
    result(store, 'first', shellResult(0, { stdout }))
    expect(suites()).toEqual(new Set(['apps/ui/src/a.test.ts']))
    call(store, 'retry', 'shell', { command })
    result(store, 'retry', shellResult(1, { stdout }))
    expect(suites()).toBeUndefined()
    call(store, 'other', 'shell', { command: 'pnpm run build' })
    result(store, 'other', shellResult(0, { stdout }))
    expect(collectArtifacts(store.events()).evidence.suites.size).toBe(0)
    call(store, 'again', 'shell', { command })
    result(store, 'again', shellResult(0, { stdout }))
    call(store, 'write', 'edit', { path: 'apps/ui/index.ts' })
    expect(suites()).toBeUndefined()
  })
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

it('失败用例、全部跳过与用例名中的 no test 必须区分', () => {
  const report = (code: number, output: string) => checkReport('node --test', code, output, '').empty
  expect(report(1, '# tests 1\n# pass 0\n# fail 1')).toBe(false)
  expect(report(0, '# tests 1\n# pass 0\n# skipped 1')).toBe(true)
  expect(report(0, 'ok 1 - no test data yet\n# tests 1\n# pass 1')).toBe(false)
})

it('插件与 shell 共用空报告、套件归属、陈旧结果和失败后修改判据', () => {
  const root = resolve('.')
  const store = log()
  const command = 'pnpm test'
  const run = (code: number, stdout?: string, stderr = '') => {
    call(store, 'a', 'plugin_call', {})
    const report = stdout === undefined ? {} : { report: checkReport(command, code, stdout, stderr) }
    store.append({ type: 'tool/result', data: {
      turn: 1, step: 1, message: { role: 'user', toolCallId: 'a', content: '已通过', isError: false },
      meta: { pluginChecks: [{ root, command, exitCode: code, ...report }] },
    } })
    return collectArtifacts(store.events(), undefined, root).evidence
  }
  expect(run(0).commands.get(command)).toBe('unverified')
  expect(run(1).commands.get(command)).toBe('failed')
  call(store, 'edit', 'edit', { path: 'a' })
  result(store, 'edit')
  expect(run(0, '', '# tests 0').commands.get(command)).toBe('unverified')
  const valid = run(0, ' ✓ other/main.test.ts (1 test)')
  expect(valid.suites.get(command)).toEqual(new Set(['other/main.test.ts']))
  expect(valid.regressions).toEqual([command])
  expect(run(0, 'ℹ pass 0').suites.size).toBe(0)
})
