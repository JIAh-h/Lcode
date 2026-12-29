import product from '../package.json' with { type: 'json' }
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ReplayLlmAdapter } from '@lcode/llm-replay'
import { createApprovalService } from '@lcode/approval'
import { normalizePath } from '@lcode/util'
import { createAgentRuntime, type AgentRuntime } from './agent-runtime.ts'
import { studioEffect } from './studio-services.ts'
import { createAutomation } from './automation.ts'
import { verifyPluginInSandbox } from './plugin-verify.ts'

const templates = fileURLToPath(new URL('../../../../apps/desktop/resources/skills/lcode-plugin-creator/templates/', import.meta.url))
let home: string
let rt: AgentRuntime
const ref = { id: 'demo.wallpaper', version: '1.0.0' }
const approve = vi.fn(async () => true)
const allowAction = vi.fn(async (): Promise<'allowed-once' | 'rejected'> => 'allowed-once')
beforeEach(async () => {
  home = normalizePath(await mkdtemp(join(tmpdir(), 'lcode-studio-')))
  approve.mockReset().mockResolvedValue(true)
  allowAction.mockReset().mockResolvedValue('allowed-once')
  rt = await createAgentRuntime({
    uiDrivers: { browser: async () => ({ step: async () => ({items:['Test'],match:true}), close: async () => {} }) },
    approval: createApprovalService({ channel: { ask: allowAction } }),
    home, builtinSkillsDir: join(templates, '../..'), confirmPlugin: approve,
    web: { fetch: async () => { throw Error('测试中禁止外部请求') }, search: async () => { throw Error('测试中禁止外部搜索') } },
  })
})
afterEach(async () => {
  await rt.dispose()
  await rm(home, { recursive: true, force: true, maxRetries: 5 })
})
async function draft(version: string, entry?: string, studio?: object, permissions?: object) {
  const path = join(home, 'draft-' + version)
  const template = join(templates, 'studio-wallpaper')
  await mkdir(path)
  const m = JSON.parse(await readFile(join(template, 'lcode.json'), 'utf8'))
  if (studio) m.contributes.studio = studio
  if (permissions) m.permissions = permissions
  await writeFile(join(path, 'lcode.json'), JSON.stringify({ ...m, version }))
  await writeFile(join(path, 'package.json'), '{"type":"module"}')
  await writeFile(join(path, 'index.js'), entry ?? await readFile(join(template, 'index.js'), 'utf8'))
  return rt.plugins.installLocal(path)
}

describe('创造模式 SDK 2', () => {
  async function conversation(cwd = home) {
    const { session_id } = await rt.sessions.create({ cwd })
    await rt.ctx.get('permissionPresets').set('完全访问')
    let id = 0
    return (name: string, args: object = {}) => rt.ctx.get('tools').execute({
      name, arguments: JSON.stringify(args), callId: 'call' + ++id,
    }, { signal: new AbortController().signal, scope: { sessionId: session_id, agentId: session_id } })
  }

  it('停用内置界面验证后桌面工具和插件都没有驱动', async () => {
    expect(rt.ctx.has('uiRunner')).toBe(true)
    await rt.services.settings.setByKey('plugins.disabled', ['ui-provider'])
    await rt.dispose()
    rt = await createAgentRuntime({ home, uiDrivers: { browser: async () => { throw Error('不应启动') } } })
    expect(rt.ctx.has('uiRunner')).toBe(false)
    expect(rt.ctx.get('tools').schemas().some(tool => tool.name === 'ui_test')).toBe(false)
  })
  it('直接调用与 SDK 2 界面计划共用授权和宿主证据，拒绝只读和未信任项目', async () => {
    const invoke = await conversation()
    const input = {target:'http://127.0.0.1:5173/',steps:[{op:'assert',target:'Test'}]}
    expect((await invoke('ui_test',input)).ok).toBe(false)
    rt.ctx.get('workspaceTrust').setTrusted(home,true)
    allowAction.mockResolvedValueOnce('rejected')
    expect((await invoke('ui_test',input)).ok).toBe(false)
    expect((await invoke('ui_test',input)).meta).toMatchObject({uiProofs:[{status:'passed'}]})
    const actions = [{ name: 'view', description: '复查', mode: 'check' }]
    const source = 'function* action(ctx){const r=yield {op:"ui",value:ctx.input};return r.status}'
    const plugin = await draft('1.0.0', source, { sdk: 2, grants:['ui'], actions }, {})
    await rt.plugins.activate(plugin)
    const args = { ...ref,name:'view',input:JSON.stringify(input) }
    expect((await invoke('plugin_call',args)).meta).toMatchObject({uiProofs:[{status:'passed'}]})
    await rt.ctx.get('permissionPresets').set('只读')
    expect((await invoke('ui_test',input)).ok).toBe(false)
    expect((await invoke('plugin_call',args)).ok).toBe(false)
  })
  it('只查到当前版本显式公开的动作，停用后旧调用失效', async () => {
    const invoke = await conversation()
    const usage = await rt.plugins.installLocal(join(templates, 'studio-usage'))
    await rt.plugins.activate(usage)
    await rt.plugins.activate(await rt.plugins.installLocal(join(templates, 'studio-wallpaper')))
    const args = { id: usage.id, version: usage.version, name: 'summary' }
    expect((await invoke('plugin_search')).value).toEqual([expect.objectContaining(args)])
    expect((await invoke('plugin_query', { ...args, name: 'notify' })).ok).toBe(false)
    expect((await invoke('plugin_query', { ...args, version: '9.0.0' })).ok).toBe(false)
    expect((await invoke('plugin_query', args)).value).toMatchObject({ text: expect.stringContaining('暂无会话用量') })
    await rt.plugins.deactivate(usage)
    expect((await invoke('plugin_search')).value).toEqual([])
    expect((await invoke('plugin_query', args)).ok).toBe(false)
  })

  it('无界面动作能接受输入，纯查询不能借用已声明的项目能力', async () => {
    const invoke = await conversation()
    const actions = [{ name: 'echo', description: '回显', mode: 'query' }]
    const source = 'function* action(ctx){if(ctx.input === "run")yield {op:"check",value:"node --test"};return ctx.input}'
    const plugin = await draft('1.0.0', source, { sdk: 2, actions }, { spawn: { allow: ['node --test'] } })
    await rt.plugins.activate(plugin)
    const shell = vi.spyOn(rt.ctx.get('shell'), 'run')
    expect((await invoke('plugin_query', { ...ref, name: 'echo', input: 'hello' })).value).toMatchObject({ text: 'hello' })
    expect((await invoke('plugin_query', { ...ref, name: 'echo', input: 'run' })).ok).toBe(false)
    expect(shell).not.toHaveBeenCalled()
    await expect(draft('1.1.0', source, { sdk: 2, actions: [...actions, ...actions] })).rejects.toThrow()
  })

  it('自动化执行已授权的 SDK 2 组合，服务更换暂停旧规则，失败证据优先于插件文案', async () => {
    const cwd = normalizePath(join(home, 'auto'))
    await mkdir(cwd)
    const init = await rt.ctx.get('shell').run(['git','init','-q'], {
      cwd, sandboxPolicy: { mode:'danger-full-access', workspaceRoot:cwd },
    })
    expect(init).toMatchObject({ kind:'foreground', exitCode:0 })
    rt.ctx.get('workspaceTrust').setTrusted(cwd,true)
    await writeFile(join(cwd,'work.md'),'change')
    const install = async (name:string) => {
      const plugin = await rt.plugins.installLocal(join(templates,'studio-'+name))
      await rt.plugins.activate(plugin)
      return plugin
    }
    for (const name of ['git','project','github']) await install(name)
    const {id,version} = await install('release')
    const check = vi.spyOn(rt.ctx.get('shell'),'run').mockImplementation(async (_,opts)=>{
      expect(opts?.sandboxPolicy).toEqual({mode:'workspace-write', workspaceRoot:cwd, allowNetwork:false})
      opts!.unattended!.beforeSpawn()
      return { kind:'foreground', exitCode:0, signal:null, timedOut:false, aborted:false, timeoutMs:30000,
        sandbox:{ enforced:true }, stdout:'# tests 1\n# pass 1', stderr:'' }
    })
    let now = Date.now()
    const auto = createAutomation(rt,()=>now)
    const draft = {
      name:'发布草稿',workspace:cwd,trigger:{kind:'interval' as const, minutes:10},
      budget:{perDay:2,perMonth:5,timeoutSeconds:120,calls:8,days:2},
      action:{kind:'plugin' as const,id,version,name:'draft',input:'今日变更'},
    }
    try {
      auto.enable(draft,auto.preview(draft))
      now+=600000
      await auto.tick()
      const first = auto.snapshot().runs[0]!
      expect(first.status,first.detail).toBe('completed')
      expect(first.detail).toContain('GitHub · 本地草稿')
      expect(first.detail).toContain('work.md')
      await install('gitlab')
      await rt.plugins.studio.bind({id,version},'hosting.release/draft','demo.gitlab')
      now+=600000
      await auto.tick()
      expect(auto.snapshot().rules[0]?.status).toBe('paused')
      expect(check).toHaveBeenCalledTimes(1)
      auto.enable(draft,auto.preview(draft),true)
      check.mockResolvedValueOnce({kind:'foreground',exitCode:0,stdout:'# tests 0',stderr:'',signal:null,
        timedOut:false,aborted:false,timeoutMs:30000,sandbox:{enforced:true}})
      await auto.tick()
      expect(auto.snapshot().runs[0]).toMatchObject({status:'failed',detail:expect.stringContaining('GitLab · 本地草稿')})
      expect(allowAction).not.toHaveBeenCalled()
    } finally { await auto.close(); check.mockRestore() }
  }, 30000)

  it('独立安装的插件在真实 Git 工作区生成本地草稿，替换托管服务不改消费方', async () => {
    const cwd = normalizePath(join(home, 'fixture'))
    await mkdir(cwd)
    const invoke = await conversation(cwd)
    rt.ctx.get('workspaceTrust').setTrusted(cwd, true)
    const init = await rt.ctx.get('shell').run(['git', 'init', '-q'], {
      cwd, sandboxPolicy: { mode: 'danger-full-access', workspaceRoot: cwd },
    })
    expect(init).toMatchObject({ kind: 'foreground', exitCode: 0 })
    await writeFile(join(cwd, 'addition.test.cjs'), "require('node:test')('real',()=>{})")
    const install = async (name: string) => {
      const ref = await rt.plugins.installLocal(join(templates, 'studio-' + name))
      await rt.plugins.activate(ref)
      return { id: ref.id, version: ref.version }
    }
    const release = await install('release')
    const host = rt.plugins.studio
    const run = () => invoke('plugin_call', { ...release, name: 'draft', input: '新功能' })
    expect((await run()).meta).toMatchObject({ diagnostic: expect.stringContaining('缺少提供方') })
    await install('git')
    const project = await install('project')
    await install('github')
    const result = await run()
    expect(result, JSON.stringify(result)).toMatchObject({ ok: true, value: { text: expect.stringContaining('GitHub · 本地草稿') },
      meta: { pluginChecks: [{ command: 'node --test', root: cwd, exitCode: 0, report: { empty: false } }],
        execution: expect.arrayContaining([expect.objectContaining({ name: 'demo.project@' + project.version + '/check', parentCallId: result.callId + ':3' })]) } })
    expect(JSON.stringify(result.value)).toContain('addition.test.cjs')
    expect(JSON.stringify(result.value)).toContain('测试通过')
    expect(JSON.stringify(result.meta)).not.toContain('新功能')
    expect(host.services(release).last).toHaveLength(3)
    await install('gitlab')
    expect((await run()).meta).toMatchObject({ diagnostic: expect.stringContaining('多个提供方') })
    const key = 'hosting.release/draft'
    await expect(host.bind(release, key, project.id)).rejects.toThrow('不兼容')
    await host.bind(release, key, 'demo.gitlab')
    await rt.plugins.deactivate(release)
    await rt.plugins.activate(release)
    expect(host.services(release).requires.find(d => d.key === key)?.selected).toBe('demo.gitlab')
    await rm(join(cwd, 'addition.test.cjs'))
    const empty = await run()
    expect(empty).toMatchObject({ ok: true, value: { text: expect.stringContaining('GitLab · 本地草稿') },
      meta: { pluginChecks: [{ report: { empty: true } }] } })
    expect(JSON.stringify(empty.value)).toContain('未发现有效测试')
    await rt.plugins.deactivate(project)
    expect((await run()).ok).toBe(false)
    expect((await invoke('plugin_search')).value).toMatchObject([{ unavailable: expect.stringContaining('project.checks') }])
    expect((await invoke('plugin_inspect', { example: 'release' })).value).toMatchObject({ template: { 'index.js': expect.stringContaining('hosting.release') } })
  }, 30000)

  it('项目动作拒绝时不运行，宿主单独记录命令与退出码，换权限后不能复用授权', async () => {
    const invoke = await conversation()
    const plugin = await rt.plugins.installLocal(join(templates, 'studio-checks'))
    await rt.plugins.activate(plugin)
    const run = () => invoke('plugin_call', { id: plugin.id, version: plugin.version, name: 'run' })
    const shell = vi.spyOn(rt.ctx.get('shell'), 'run').mockResolvedValue({
      kind: 'foreground', exitCode: 1, stdout: 'pass', stderr: 'test error', aborted: false, timedOut: false,
      signal: null, timeoutMs: 90000, sandbox: { enforced: true },
    })
    expect((await run()).ok).toBe(false)
    rt.ctx.get('workspaceTrust').setTrusted(home, true)
    allowAction.mockResolvedValueOnce('allowed-once').mockResolvedValueOnce('rejected')
    expect((await run()).ok).toBe(false)
    expect(shell).not.toHaveBeenCalled()
    const result = await run()
    expect(result.meta).toMatchObject({ pluginChecks: [{ command: 'node --test', exitCode: 1, root: home, report: { empty: false } }],
      execution: expect.arrayContaining([expect.objectContaining({ effect: 'check', phase: 'completed' })]) })
    shell.mockResolvedValueOnce({
      kind: 'foreground', exitCode: 0, stdout: '# tests 0', stderr: '', aborted: false, timedOut: false,
      signal: null, timeoutMs: 90000, sandbox: { enforced: true },
    })
    expect((await run()).meta).toMatchObject({ pluginChecks: [{ report: { empty: true } }] })
    await rt.ctx.get('permissionPresets').set('只读')
    expect((await run()).ok).toBe(false)
    expect(shell).toHaveBeenCalledTimes(2)
  })

  it.each(['wallpaper', 'checks', 'usage'])('独立临时安装与行为验证 %s', async name => {
    const result = await verifyPluginInSandbox({ path: join(templates, 'studio-' + name), realHome: home })
    expect(result.activationError).toBeUndefined()
    expect(result.views).toContain('settings.section')
    if (name === 'checks') expect(result.simulatedActions).toEqual(expect.arrayContaining(['conversation.top/run', 'agent/run']))
    expect(rt.plugins.list()).toEqual([])
  })

  async function templateTools() {
    const execute = await conversation(normalizePath(templates))
    return async (name: string, args: Record<string, unknown>) => {
      const result = await execute(name, args)
      expect(result.ok, JSON.stringify(result)).toBe(true)
      return result.value
    }
  }

  it('真实工具按会话工作区发现、试用和安装，拒绝后不启动', async () => {
    const invoke = await templateTools()
    const catalog = await invoke('plugin_inspect', {})
    expect(catalog).toMatchObject({
      product: product.version, sdk: 2,
      manifest: { $schema: 'https://lcode.dev/schema/plugin-1.json', entry: './index.js', contributes: { studio: { sdk: 2 } } },
      contract: { media: expect.stringContaining('background'), usage: expect.stringContaining('cached'), check: expect.stringContaining('exitCode') },
    })
    expect(catalog).not.toHaveProperty('template')
    expect(catalog).toMatchObject({ contract: { binding: expect.stringContaining('选择框'), check: expect.stringContaining('status') } })
    expect(await invoke('plugin_inspect', { example: 'checks' })).toMatchObject({ template: { 'index.js': expect.stringContaining('function* action') } })
    expect(await invoke('plugin_verify', { path: 'studio-checks' })).toMatchObject({ passed: true, simulatedActions: ['conversation.top/run', 'agent/run'] })
    approve.mockResolvedValueOnce(false)
    expect(await invoke('plugin_install', { path: 'studio-checks' })).toMatchObject({ enabled: false })
    expect(rt.plugins.studio.list()).toHaveLength(0)
    expect(await invoke('plugin_install', { path: 'studio-wallpaper' })).toMatchObject({ enabled: true })
    expect(rt.plugins.studio.list()).toHaveLength(1)
  }, 30000)

  it('发布插件自检报告缺少的服务，补全提供方后验证调用链', async () => {
    const invoke = await templateTools()
    expect(await invoke('plugin_verify', { path: 'studio-release' })).toMatchObject({ passed: false, problems: [expect.stringContaining('缺少提供方')] })
    expect(await invoke('plugin_verify', { path: 'studio-release', providers: ['studio-project', 'studio-git', 'studio-github'] }))
      .toMatchObject({ passed: true, simulatedServices: [expect.stringContaining('git.changes'), expect.stringContaining('project.checks'),
        expect.stringContaining('hosting.release')] })
  })

  it.each([['passed', '测试通过'], ['empty', '未发现有效测试'], ['failed', '测试失败']])(
    '发布插件自检在两个入口一致展示 %s 结果', async (checkScenario, summary) => {
      const invoke = await templateTools()
      const simulation = await invoke('plugin_verify', { path: 'studio-release', checkScenario,
        providers: ['studio-git', 'studio-project', 'studio-gitlab'] })
      expect(simulation).toMatchObject({ passed: true, checkScenario, simulatedOutputs: [
        { action: 'conversation.top/draft', text: expect.stringContaining(summary) },
        { action: 'agent/draft', text: expect.stringContaining(summary) },
      ] })
    },
  )

  it('自检覆盖选取媒体后的视图，拒绝将背景放进控件数组', async () => {
    await draft('1.0.0', `function render(ctx) {
      if (ctx.slot === 'theme') return { nodes: ctx.config.pick ? [{ type: 'background', label: '无效' }] : [] }
      return { nodes: [{ type: 'media', key: 'pick', label: '选择' }] }
    }`)
    const checked = await verifyPluginInSandbox({ path: join(home, 'draft-1.0.0'), realHome: home })
    expect(checked.activationError).toContain('控件')
    expect(rt.plugins.studio.list()).toHaveLength(0)
  })

  it('检验插件时使用非空用量触发条件分支', async () => {
    await draft('1.0.0', `function render(ctx) {
      return { nodes: ctx.usage.length ? [{ type: 'stat' }] : [] }
    }`, { sdk: 2, slots: ['sidebar.bottom'], grants: ['usage'] })
    const checked = await verifyPluginInSandbox({ path: join(home, 'draft-1.0.0'), realHome: home })
    expect(checked.activationError).toContain('label')
  })

  it('版本升级保留原配置，异常版本不覆盖旧版，回退可用', async () => {
    const p = rt.plugins
    await p.activate(await draft('1.0.0'))
    await p.studio.change(ref, 'settings.section', 'opacity', 61, async () => undefined)
    const newer = await draft('1.1.0')
    await p.activate(newer)
    expect((await p.studio.view(newer)).config.opacity).toBe(61)
    await p.studio.change(newer, 'settings.section', 'opacity', 48, async () => undefined)
    const broken = await draft('1.2.0', 'function render() { return { nodes: [{type:"bad"}] } }')
    await expect(p.activate(broken)).rejects.toThrow('控件')
    expect(p.list().filter(x => x.state === 'enabled').map(x => x.version)).toEqual(['1.1.0'])
    await p.activate(ref)
    expect((await p.studio.view(ref)).config.opacity).toBe(61)
    await expect(p.studio.view(newer)).rejects.toThrow('未启用')
    await expect(p.studio.change(ref, 'settings.section', 'opacity', 999, async () => undefined)).rejects.toThrow('约束')
    expect(p.inspect().map(x => x.version)).toEqual(['1.0.0'])
  })

  it('费用按模型、缓存命中和输出计价，缺失信息或费率格式错误不会被当作零费用', async () => {
    const plugin = await rt.plugins.installLocal(join(templates, 'studio-usage'))
    await rt.plugins.activate(plugin)
    const host = rt.plugins.studio
    const read = async () => (await host.view(plugin, [
      { model: 'local/m', input: 1000000, output: 100000, cached: 500000, missing: 0 },
      { model: 'remote/n', input: 25, output: 0, cached: 0, missing: 1 },
    ])).views['sidebar.bottom']!.nodes
    expect(await read()).toContainEqual(expect.objectContaining({ label: 'local/m', value: '1100000 tok · 费用未知' }))
    await host.change(plugin, 'settings.section', 'prices', '{"local/m":[20,2,30]}', async () => undefined)
    const rows = await read()
    expect(rows).toContainEqual({ type: 'stat', label: '已统计费用', value: '¥14.0000' })
    expect(rows).toContainEqual(expect.objectContaining({ label: '已达到每日费用提醒阈值' }))
    expect(rows).toContainEqual(expect.objectContaining({ label: '部分费率或用量缺失，合计不完整' }))
    await host.change(plugin, 'settings.section', 'prices', '[1]', async () => undefined)
    expect(await read()).toEqual([expect.objectContaining({ type: 'notice', label: expect.stringContaining('JSON') })])
  })

  it('限制脚本时间且不暴露应用、文件、网络或渲染器对象', async () => {
    const hostile = await draft('1.0.0', 'function render(){while(true){}}')
    await expect(rt.plugins.activate(hostile)).rejects.toThrow('插件执行失败')
    const safe = await draft('1.1.0', 'function render(){return {nodes:[{type:"text",label:[typeof process,typeof document,typeof fetch,typeof require,typeof window].join(",")}]}}')
    await rt.plugins.activate(safe)
    expect((await rt.plugins.studio.view(safe)).views.theme?.nodes[0]?.label).toBe(Array(5).fill('undefined').join(','))
  })

  it('不接受混合宿主、未知权限或复合命令', async () => {
    await expect(draft('1.0.0', undefined, { sdk: 2, slots: ['theme'], grants: ['all'] })).rejects.toThrow()
    await expect(draft('1.0.1', undefined, undefined, { spawn: { allow: ['node --test && echo hi'] } })).rejects.toThrow()
    await expect(draft('1.0.2', undefined, undefined, { spawn: { allow: ['node --test --help'] } })).rejects.toThrow()
    const legacyDir = join(home, 'mixed')
    await mkdir(legacyDir)
    const manifest = JSON.parse(await readFile(join(templates, 'studio-wallpaper', 'lcode.json'), 'utf8'))
    manifest.contributes.tools = ['demo']
    await writeFile(join(legacyDir, 'lcode.json'), JSON.stringify(manifest))
    await writeFile(join(legacyDir, 'package.json'), '{"type":"module"}')
    await writeFile(join(legacyDir, 'index.js'), 'export function activate() {}')
    await expect(rt.plugins.installLocal(legacyDir)).rejects.toThrow('tools')
    const v1 = await draft('1.1.0')
    await rt.plugins.activate(v1)
    const item = rt.plugins.list()[0]!
    await writeFile(join(item.installPath, 'index.js'), 'bad')
    await expect(rt.plugins.activate(v1)).rejects.toThrow('修改')
  })

  it.each(['check', 'fetch', 'read', 'model', 'save', 'notify'])('未授权 %s 不进入宿主', async op => {
    const script = 'function render(){return {nodes:[{type:"button",label:"run",action:"test"}]}}\n' +
      'function* action(){yield ' + JSON.stringify({ op, value: op === 'save' ? { x: 2 } : 'https://example.org' }) + '}'
    await rt.plugins.activate(await draft('1.0.0', script))
    const io = vi.fn()
    await expect(rt.plugins.studio.act(ref, 'settings.section', 'test', [], io)).rejects.toThrow('未授权')
    expect(io).not.toHaveBeenCalled()
  })

  it('在动作等待时停用，取消服务和后续写入', async () => {
    const plugin = await rt.plugins.installLocal(join(templates, 'studio-checks'))
    await rt.plugins.activate(plugin)
    const call = rt.plugins.studio.act(plugin, 'conversation.top', 'run', [], async (_, signal) => {
      await rt.plugins.deactivate(plugin)
      expect(signal.aborted).toBe(true)
      return { exitCode: 0 }
    })
    await expect(call).rejects.toThrow()
    await rt.plugins.activate(plugin)
    expect((await rt.plugins.studio.view(plugin)).views['conversation.top']?.nodes).toHaveLength(1)
  })

  it('通过已声明的能力读取项目文件、请求网络、使用当前模型和保存结果', async () => {
    const { session_id } = await rt.sessions.create({ cwd: home })
    rt.ctx.get('workspaceTrust').setTrusted(home, true)
    await writeFile(join(home, 'probe.txt'), 'from-file')
    const adapter = new ReplayLlmAdapter({ provider: 'custom', model: 'studio-model', chunks: [
      { type: 'done', message: { role: 'assistant', content: [{ type: 'text', text: 'from-model' }] } },
    ] })
    rt.ctx.get('llm').register(adapter)
    await rt.ctx.get('agentDefaultModel').set({ provider: 'custom', model: 'studio-model' })
    const fetch = vi.spyOn(rt.ctx.get('web'), 'fetch').mockResolvedValue({
      url: 'https://example.org/', finalUrl: 'https://example.org/', status: 200, title: 'sample',
      contentType: 'text/plain', text: 'from-web', truncated: false, fetchedAt: 1,
    })
    const source = `
      function render(ctx) { return { nodes: [
        { type: 'button', label: 'run', action: 'run' },
        { type: 'text', label: ctx.storage.summary ?? '' }
      ] } }
      function* action() {
        const read = yield { op: 'read', value: 'probe.txt' }
        const resp = yield { op: 'fetch', value: 'https://example.org/' }
        const reply = yield { op: 'model', value: 'summarize' }
        const summary = [read, resp.text, reply.text].join('/')
        yield { op: 'save', value: { summary } }
        yield { op: 'notify', value: summary }
        return summary
      }`
    const plugin = await draft('1.0.0', source, { sdk: 2, slots: ['settings.section'], grants: ['model','notify','storage'] },
      { fs: { read: ['probe.txt'] }, network: { domains: ['example.org'] } })
    await rt.plugins.activate(plugin)
    const ui = { approve, notify: vi.fn() }
    const result = await rt.plugins.studio.act(plugin, 'settings.section', 'run', [],
      (effect, signal) => studioEffect(rt, session_id, effect, signal, ui))
    expect(fetch).toHaveBeenCalledWith(expect.objectContaining({ redirectPolicy: { allowedHosts: ['example.org'] } }))
    expect(approve).toHaveBeenCalledTimes(3)
    expect(adapter.remaining).toBe(0)
    expect(result).toBe('from-file/from-web/from-model')
    expect(ui.notify).toHaveBeenCalledWith(result)
    await rt.plugins.deactivate(plugin)
    await rt.plugins.activate(plugin)
    expect((await rt.plugins.studio.view(plugin)).views['settings.section']?.nodes[1]?.label).toBe(result)
    await rt.plugins.uninstall(plugin)
    await expect(readFile(join(home, 'plugin-data', ref.id, '1.0.0.json'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('只读、计划模式以及授权期间撤销信任都不启动项目命令', async () => {
    const { session_id } = await rt.sessions.create({ cwd: home })
    const trust = rt.ctx.get('workspaceTrust')
    trust.setTrusted(home, true)
    const shell = vi.spyOn(rt.ctx.get('shell'), 'run')
    const run = () => studioEffect(rt, session_id, { op: 'check', value: 'node --test' },
      new AbortController().signal, { approve, notify: vi.fn() })
    await rt.ctx.get('permissionPresets').set('只读')
    await expect(run()).rejects.toThrow('只读')
    await rt.ctx.get('permissionPresets').set('完全访问')
    rt.ctx.get('planMode').enter(session_id)
    await expect(run()).rejects.toThrow('计划模式')
    expect(approve).not.toHaveBeenCalled()
    rt.ctx.get('planMode').cancel(session_id)
    approve.mockImplementationOnce(async () => { trust.setTrusted(home, false); return true })
    await expect(run()).rejects.toThrow('变化')
    expect(shell).not.toHaveBeenCalled()
  })

  it('拒绝授权时不执行网络或工作区操作', async () => {
    const ui = { approve: async () => false, notify: vi.fn() }
    const signal = new AbortController().signal
    await expect(studioEffect(rt, '', { op: 'fetch', value: 'https://example.org' }, signal, ui)).rejects.toThrow('拒绝')
    await expect(studioEffect(rt, '', { op: 'check', value: 'node --test' }, signal, ui)).rejects.toThrow('信任')
  })
})
