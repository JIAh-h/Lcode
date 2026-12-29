import { afterEach, beforeEach, expect, it } from 'vitest'
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { normalizePath } from '@lcode/util'
import { createApprovalService } from '@lcode/approval'
import { createLinuxSandbox } from '@lcode/sandbox-linux'
import { rebuildIndex, openIndexDb } from '@lcode/session-persistence-sqlite'
import { createAgentRuntime, type AgentRuntime } from './agent-runtime.ts'

const templates = fileURLToPath(
  new URL('../../../../apps/desktop/resources/skills/lcode-plugin-creator/templates/', import.meta.url),
)
const meta = { name: '共享测试', publisher: 'Lcode Studio', description: '离线分发' }
let root: string, a: AgentRuntime, b: AgentRuntime
function runtime(name: string) {
  return createAgentRuntime({ home: normalizePath(join(root, name)), builtinSkillsDir: join(templates, '../..') })
}
beforeEach(async () => {
  root = normalizePath(await mkdtemp(join(tmpdir(), 'lcode-exchange-')))
  a = await runtime('author')
  b = await runtime('reader')
})
afterEach(async () => {
  await a?.dispose()
  await b?.dispose()
  await rm(root, { recursive: true, force: true, maxRetries: 5 })
})
async function source(name: string, version?: string, modify?: (m: any) => void) {
  const original = join(templates, 'studio-' + name)
  if (!version) return a.plugins.installLocal(original)
  const folder = join(root, name + version)
  await cp(original, folder, { recursive: true })
  const m = JSON.parse(await readFile(join(folder, 'lcode.json'), 'utf8'))
  m.version = version
  modify?.(m)
  await writeFile(join(folder, 'lcode.json'), JSON.stringify(m))
  await writeFile(join(folder, '.env'), 'NOT_FOR_EXPORT')
  return a.plugins.installLocal(folder)
}
const pack = (...selection: { id: string; version: string }[]) => a.plugins.exchange.pack(selection, meta)
const importing = (bytes: Buffer) => ({ action: 'import' as const, bytes })
async function apply(req: Parameters<typeof b.plugins.exchange.inspect>[0]) {
  const plan = await b.plugins.exchange.inspect(req)
  expect(plan.issues).toEqual([])
  expect(await b.plugins.exchange.apply(req, plan.seal)).toEqual([])
  return plan.receipt.group
}
it.each(['native', 'unavailable'])('创造模式导出遵循只读策略和桌面确认，取消后不报告成功（%s）', async (mode) => {
  await a.dispose()
  let calls = 0
  let approvals = 0
  let consent = false
  a = await createAgentRuntime({
    home: normalizePath(join(root, 'creator')),
    // No native helper: the policy must ask before the desktop offers a save dialog.
    ...(mode === 'unavailable' ? { sandbox: createLinuxSandbox({ platform: 'linux' }) } : {}),
    approval: createApprovalService({
      channel: {
        ask: async () => {
          approvals++
          return consent ? 'allowed-once' : 'rejected'
        },
      },
    }),
    offerPluginExport: async (draft) => {
      calls++
      expect(draft.publisher).toBe(meta.publisher)
      return undefined
    },
  })
  const { session_id } = await a.sessions.create({ cwd: normalizePath(join(root, 'creator')) })
  const run = () =>
    a.ctx.get('tools').execute(
      {
        name: 'plugin_export',
        arguments: JSON.stringify({ ...meta, selection: [{ id: 'demo.wallpaper', version: '1.0.0' }] }),
        callId: 'export',
      },
      { signal: new AbortController().signal, scope: { sessionId: session_id, agentId: session_id } },
    )
  await a.ctx.get('permissionPresets').set('完全访问')
  expect((await run()).ok).toBe(false)
  a.ctx.get('workspaceTrust').setTrusted(normalizePath(join(root, 'creator')), true)
  await a.ctx.get('permissionPresets').set('只读')
  expect((await run()).ok).toBe(false)
  expect(calls).toBe(0)
  expect(approvals).toBe(0)
  await a.ctx.get('permissionPresets').set('完全访问')
  if (mode === 'unavailable') {
    expect((await run()).ok).toBe(false)
    expect(approvals).toBe(1)
    expect(calls).toBe(0)
  }
  consent = true
  const result = await run()
  expect(result, JSON.stringify(result)).toMatchObject({ ok: true, value: { exported: false } })
  expect(calls).toBe(1)
})

it('独立目录导入、升级、重建索引、重启回退及卸载均保留正确配置', async () => {
  const v1 = await source('wallpaper', '1.0.0')
  const v2 = await source('wallpaper', '1.1.0', (m) => m.contributes.studio.grants.push('notify'))
  await a.plugins.activate(v1)
  await a.plugins.studio.change(v1, 'settings.section', 'opacity', 73, async () => undefined)
  const bytes = await pack(v1)
  expect(bytes.toString()).not.toMatch(/NOT_FOR_EXPORT|PRIVATE KEY|"opacity":73/)
  const group = await apply(importing(bytes))
  expect((await b.plugins.studio.view(v1)).config.opacity).not.toBe(73)
  await b.plugins.studio.change(v1, 'settings.section', 'opacity', 63, async () => undefined)
  const update = importing(await pack(v2))
  const plan = await b.plugins.exchange.inspect(update)
  expect(plan.rows[0]?.added).toContain('发送通知')
  await apply(update)
  expect((await b.plugins.studio.view(v2)).config.opacity).toBe(63)
  await b.plugins.studio.change(v2, 'settings.section', 'opacity', 45, async () => undefined)
  await b.dispose()
  await rebuildIndex({ home: normalizePath(join(root, 'reader')) })
  b = await runtime('reader')
  expect((await b.plugins.studio.view(v2)).config.opacity).toBe(45)
  await apply({ action: 'rollback', group })
  expect((await b.plugins.studio.view(v1)).config.opacity).toBe(63)
  await apply({ action: 'pause', group })
  expect(b.plugins.studio.list()).toHaveLength(0)
  await apply({ action: 'resume', group })
  expect(b.plugins.studio.list()).toHaveLength(1)
  await apply({ action: 'remove', group })
  expect(b.plugins.list()).toHaveLength(0)
})
it('发布助手按依赖顺序成组启用、拒绝缺失和冲突，受保护的共用服务保留至最后一次卸载', async () => {
  const git = await source('git'),
    project = await source('project'),
    hub = await source('github'),
    lab = await source('gitlab'),
    app = await source('release')
  const api = b.plugins.exchange
  expect((await api.inspect(importing(await pack(app)))).issues.join()).toContain('缺少提供方')
  expect((await api.inspect(importing(await pack(git, project, hub, lab, app)))).issues.join()).toContain('多个提供方')
  const single = await apply(importing(await pack(git)))
  const request = importing(await pack(app, project, git, hub))
  expect((await api.inspect(request)).order.at(-1)).toBe(app.id)
  const group = await apply(request)
  await expect(b.plugins.uninstall(git)).rejects.toThrow('插件中心')
  await apply({ action: 'remove', group: single })
  expect(b.plugins.studio.automationPlan(app, 'draft').plugins).toHaveLength(4)
  await apply({ action: 'remove', group })
  const other = await apply({
    ...importing(await pack(app, project, git, hub, lab)),
    choices: { [app.id]: { 'hosting.release/draft': lab.id } },
  })
  const before = b.plugins.studio.automationPlan(app, 'draft')
  expect(before.plugins).toContain('demo.gitlab@' + lab.version)
  await b.plugins.studio.bind(app, 'hosting.release/draft', hub.id)
  const after = b.plugins.studio.automationPlan(app, 'draft')
  expect(after.plugins).toContain('demo.github@' + hub.version)
  expect(after.fingerprint).not.toEqual(before.fingerprint)
  await apply({ action: 'remove', group: other })
  expect(b.plugins.list()).toHaveLength(0)
})
it('升级整套插件，保留原有本地组件，允许清理损坏的共享版本', async () => {
  const wall = await source('wallpaper'),
    usage = await source('usage')
  const local = await b.plugins.installLocal(join(templates, 'studio-usage'))
  const group = await apply(importing(await pack(wall, usage)))
  const update = await source('wallpaper', '1.2.0')
  await apply(importing(await pack(update, usage)))
  expect(b.plugins.studio.list().find((p) => p.id === wall.id)?.version).toBe('1.2.0')
  await apply({ action: 'rollback', group })
  expect(b.plugins.studio.list().find((p) => p.id === wall.id)?.version).toBe(wall.version)
  const installed = b.plugins.list().find((p) => p.id === wall.id && p.version === wall.version)!
  await writeFile(join(installed.installPath, 'index.js'), 'invalid')
  await expect(b.plugins.source(wall)).rejects.toThrow('修改')
  await apply({ action: 'remove', group })
  expect(b.plugins.list()).toMatchObject([{ id: local.id, state: 'installed' }])
})
it('拒绝自依赖、错误的服务版本和缺少提供方的更新', async () => {
  const cycle = await source('git', '1.1.0', (m) => {
    m.contributes.studio.requires = m.contributes.studio.provides
  })
  const api = b.plugins.exchange
  expect((await api.inspect(importing(await pack(cycle)))).issues.join()).toContain('循环依赖')
  const git = await source('git'),
    project = await source('project'),
    hub = await source('github'),
    app = await source('release')
  await apply(importing(await pack(app, project, git, hub)))
  const broken = await source('git', '2.0.0', (m) => {
    m.contributes.studio.provides[0].version = 2
  })
  const req = importing(await pack(app, project, broken, hub))
  const plan = await api.inspect(req)
  expect(plan.issues.join()).toContain('不兼容')
  await expect(api.apply(req, plan.seal)).rejects.toThrow('不兼容')
  expect(b.plugins.studio.automationPlan(app, 'draft').plugins).toContain('demo.git@' + git.version)
})
it('篡改、来源变化、过期计划及数据库故障不会留下半套安装或丢失旧版', async () => {
  const usage = await source('usage'),
    checks = await source('checks')
  const bytes = await pack(usage)
  const api = b.plugins.exchange
  await expect(api.inspect(importing(Buffer.from(bytes.toString().replace(meta.name, 'changed'))))).rejects.toThrow(
    '签名',
  )
  const req = importing(await pack(usage, checks))
  const stale = await api.inspect(req)
  await apply(importing(bytes))
  await expect(api.apply(req, stale.seal)).rejects.toThrow('变化')
  const db = openIndexDb({ home: normalizePath(join(root, 'reader')) })
  db.exec("CREATE TRIGGER fail_receipt BEFORE INSERT ON plugin_receipts BEGIN SELECT RAISE(ABORT, 'rollback'); END")
  await expect(api.apply(req, (await api.inspect(req)).seal)).rejects.toThrow('rollback')
  expect(b.plugins.list()).toHaveLength(1)
  expect(b.plugins.studio.list().map((m) => m.id)).toEqual([usage.id])
  db.exec('DROP TRIGGER fail_receipt')
  await apply(req)
  expect(b.plugins.studio.list()).toHaveLength(2)
  await a.dispose()
  a = await runtime('stranger')
  await expect(api.inspect(importing(await pack(await source('usage', '2.0.0'))))).rejects.toThrow('指纹')
})
