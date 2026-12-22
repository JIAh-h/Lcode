// 离线运行。生成器、解决方案与验证程序来自本仓库，不接受外部题库或模型参数。
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { cpSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { createAgentRuntime } from '../../packages/bundle/lcode-desktop/src/agent-runtime.ts'
import { deriveTaskProgress } from '../../packages/core/session/src/index.ts'
import { createApprovalService } from '../../packages/interaction/approval/src/index.ts'
import { ReplayLlmAdapter } from '../../packages/llm/llm-replay/src/index.ts'
import { closeIndexDb } from '../../packages/session-persistence/session-persistence-sqlite/src/index.ts'
import { normalizePath } from '../../packages/util/src/index.ts'

const model = { provider: 'engineering-replay', model: 'reference' }
const command = 'node --test'
const call = (callId, name, input) => ({
  ...model, chunks: [
    { type: 'tool-call-delta', callId, name, argsDelta: JSON.stringify(input) },
    { type: 'done', message: { role: 'assistant', content: [{ type: 'tool_use', id: callId, name, input }] } },
  ],
})
const check = id => call(id, 'shell', { command, description: '执行仓库的 Node 测试' })
const done = { ...model, chunks: [{ type: 'done', message: { role: 'assistant', content: [{ type: 'text', text: '请核对实际检查结果。' }] } }] }

// 与 task-eval.test.ts 一致，使用固定的沙箱测试替身。只执行生成的可信 Node 用例。
const boundary = { state: 'enforced', plannedMechanism: 'test', message: '离线测试替身' }
const sandbox = {
  status: async () => ({
    available: true, mechanism: 'test', degraded: false, knownEscapeSurfaces: [],
    capabilities: { platform: 'test', mechanism: 'test', reason: '离线测试替身',
      boundaries: { filesystem: boundary, network: boundary, spawn: boundary } },
  }),
  wrap: async argv => ({ enforced: true, wrappedArgv: argv }),
}
globalThis.fetch = async () => { throw new Error('离线评测禁止联网') }
const temp = mkdtempSync(join(realpathSync(tmpdir()), 'lcode-offline-'))
const home = normalizePath(join(temp, 'home'))
const suite = join(temp, 'suite')
let runtime
try {
  execFileSync(process.execPath, [join(import.meta.dirname, 'generate.mjs'), suite], { stdio: 'inherit' })
  const tasks = readdirSync(suite).sort().map(id => {
    const dir = join(suite, id)
    const workspace = normalizePath(join(dir, 'fixture'))
    const { prompt } = JSON.parse(readFileSync(join(dir, 'task.json'), 'utf8'))
    const scripts = [check('red')]
    const solution = join(dir, 'solution')
    const files = readdirSync(solution, { withFileTypes: true, recursive: true }).filter(entry => entry.isFile())
    const paths = files.map(entry => {
      const path = normalizePath(join(entry.parentPath, entry.name)).slice(normalizePath(solution).length + 1)
      assert.match(path, /^src\/[\w-]+\.mjs$/)
      scripts.push(call('write-' + entry.name, 'write', { path, content: readFileSync(join(solution, path), 'utf8') }))
      return path
    })
    scripts.push(check('green'), done)
    return { id, dir, workspace, prompt, scripts, paths }
  })
  assert.equal(tasks.length, 20)
  const adapter = new ReplayLlmAdapter(tasks.flatMap(task => task.scripts))
  const approval = createApprovalService({ channel: {
    ask: async request => request.action.tool === 'shell' ? 'allowed-once' : 'rejected',
  } })
  runtime = await createAgentRuntime({ home, sandbox, approval, profile: 'cli-default' })
  runtime.ctx.get('llm').register(adapter)
  await runtime.ctx.get('agentDefaultModel').set(model)
  for (const { id, dir, workspace, prompt, paths } of tasks) {
    runtime.ctx.get('workspaceTrust').setTrusted(workspace, true)
    const { session_id } = await runtime.sessions.create({ cwd: workspace })
    const { agent_id } = await runtime.agents.create({ session_id })
    const session = runtime.sessions.sessionServiceFor(session_id)
    await runtime.agents.followup({ agent_id, content: [{ type: 'text', text: prompt }] })
    const deadline = Date.now() + 30000
    while (!session.events().some(event => event.type === 'turn/end') && Date.now() < deadline) await delay(25)
    const events = session.events()
    assert.equal(events.find(event => event.type === 'turn/end')?.data.reason, 'completed', id)
    const progress = deriveTaskProgress(events)
    const testResults = events.filter(event => event.type === 'tool/result' && ['red', 'green'].includes(event.data.message.toolCallId))
    assert.deepEqual(testResults.map(event => JSON.parse(event.data.message.content).exitCode), [1, 0], id)
    assert.equal(progress?.status, 'passed', id + ' ' + JSON.stringify([progress?.reasons, progress?.warnings]))
    assert.deepEqual(progress.regressions, [command], id)
    assert.deepEqual(new Set(progress.changedPaths), new Set(paths), id)
    cpSync(join(dir, 'hidden'), workspace, { recursive: true })
    const result = spawnSync(process.execPath, ['verify.mjs'], { cwd: workspace, encoding: 'utf8', timeout: 10000 })
    assert.equal(result.status, 0, id + ' ' + result.stderr)
    console.log(id, '先失败 → 参考修改 → 通过 → 独立检查通过')
  }
  assert.equal(adapter.remaining, 0)
  console.log('20/20 离线回放通过。参考修改由脚本提供，不计入真实模型完成率。')
} finally {
  await runtime?.dispose()
  closeIndexDb(home)
  rmSync(temp, { recursive: true, force: true, maxRetries: 3 })
}
