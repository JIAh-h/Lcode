// 手动验收，会使用本机已配置的默认模型，可能产生费用。请从仓库根目录使用 tsx 运行。
import { cpSync, mkdirSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs'
import { dirname, join, relative, resolve, isAbsolute } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { createApprovalService } from '@lcode/approval'
import { createAgentRuntime, createDesktopModelFeature, createServices } from '@lcode/lcode-desktop'
import { normalizePath, resolveLcodeHome } from '@lcode/util'

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const prompts = {
  wallpaper: '我想自定义 Lcode 背景。帮我做一个动态壁纸插件，能在侧边栏选本机图片或视频当壁纸、开关显示、调透明度，设置里还能调模糊，重启要记住我的选择，停用就恢复原样。',
  usage: '帮我做个今日模型费用插件，在侧边栏按模型显示本机今天的会话 token 用量和估算人民币费用。设置中可以给不同模型分别填每百万普通输入、缓存命中输入和输出的单价，可以设每日预算。达到预算要醒目提醒，可以手动发系统通知。费率或用量缺失时要说清楚。',
  checks: '我想在 Lcode 会话顶部一键检查当前项目。做个插件，在已信任项目里先运行 node --test，也能在设置中换成 pnpm test，测试成功后默认再运行 pnpm run typecheck，类型检查可以关闭。每条命令都要先问我，失败显示原因并停止，记住上次检查摘要。',
}
const cases = process.argv.slice(2)
if (!cases.length || cases.some(id => !Object.hasOwn(prompts, id))) throw Error('请明确指定验收项 wallpaper usage checks')
mkdirSync(join(repo, 'out'), { recursive: true })
const target = mkdtempSync(join(repo, 'out', 'creator-live-'))
console.log('OUTPUT', target)
const live = await createDesktopModelFeature({ home: resolveLcodeHome() })
const model = live.ctx.get('agentDefaultModel').get()
if (!model) throw Error('请先在桌面端选择模型')
const adapter = live.ctx.get('llm').get(model.provider)
if (!adapter) throw Error('当前模型服务不可用')
console.log('MODEL', model.provider, model.model)
try {
  for (const id of cases) await run(id)
} finally { live.dispose() }

async function run(id) {
  const root = mkdtempSync(join(tmpdir(), 'lcode-live-creator-'))
  const workspace = normalizePath(join(root, 'workspace'))
  const home = normalizePath(join(root, 'home'))
  const report = join(target, id)
  mkdirSync(report)
  mkdirSync(workspace)
  const skill = 'lcode-plugin-creator'
  const docs = join(home, 'skills', skill)
  mkdirSync(docs, { recursive: true })
  // 提供公共契约，不分发成品源码或示例目录。各用例不共享 home、项目、会话、配置和插件。
  cpSync(join(repo, 'apps/desktop/resources/skills', skill, 'SKILL.md'), join(docs, 'SKILL.md'))
  const services = createServices({ home })
  const unregister = services.ctx.get('llm').register(adapter)
  const prompt = prompts[id] + ' 请在当前空工作区从零编写，不要查阅或复制现有插件或模板。完成后先自检，再安装并启用这个插件。'
  const stats = { id, prompt, model: model.provider + '/' + model.model, requests: 0, input: 0, cached: 0, output: 0, missing: 0, tools: [], reason: 'error' }
  let rt, off
  try {
    await services.ctx.get('agentDefaultModel').set(model)
    rt = await createAgentRuntime({
      home, workspaceRoot: workspace, services,
      approval: createApprovalService({ channel: { ask: async () => 'allowed-once' } }),
      // 此验收只在一次性环境授权 SDK 2 的安装，不同意执行旧版 JS 或模型生成的命令。
      confirmPlugin: async ref => !!(await rt.plugins.source(ref)).manifest.contributes.studio,
    })
    const tools = rt.ctx.get('tools')
    tools.restrict(['plugin_inspect', 'plugin_verify', 'plugin_install', 'skill_list', 'skill_load', 'read', 'write', 'edit', 'glob', 'grep', 'todo_write'])
    tools.guard(call => {
      if (!['plugin_verify','plugin_install','read','write','edit','glob','grep'].includes(call.name)) return 'abstain'
      const data = JSON.parse(call.arguments)
      for (const key of ['path', 'file_path', 'cwd', 'root', 'directory']) {
        if (typeof data[key] !== 'string') continue
        const rel = relative(workspace, resolve(workspace, data[key]))
        if (data[key].startsWith('~') || rel.startsWith('..') || isAbsolute(rel)) return 'deny'
      }
      return 'abstain'
    })
    await rt.ctx.get('permissionPresets').set('工作区内修改')
    rt.ctx.get('workspaceTrust').setTrusted(workspace, true)
    const { session_id } = await rt.sessions.create({ cwd: workspace, title: 'creator-live-' + id })
    rt.ctx.get('sessionPreset').setPreset(session_id, 'creator', 'user')
    const { agent_id } = await rt.agents.resume({ session_id })
    let finish
    const done = new Promise(resolve => { finish = resolve })
    const toolById = new Map()
    const verified = new Set()
    let invalid = 0
    let answer = ''
    off = rt.watchSession(session_id, event => {
      const d = event.data
      if (event.type === 'assistant/message') {
        stats.requests++
        if (!d.usage) stats.missing++
        stats.input += d.usage?.input ?? 0
        stats.cached += d.usage?.cacheRead ?? 0
        stats.output += d.usage?.output ?? 0
        answer = d.message.content.filter(c => c.type === 'text').map(c => c.text).join('')
      }
      if (event.type === 'tool/call') {
        stats.tools.push(d.name)
        toolById.set(d.callId, d.name)
        console.log(id, stats.requests, d.name)
      }
      if (event.type === 'tool/result') {
        const name = toolById.get(d.message.toolCallId)
        if (name === 'plugin_verify' && !d.message.isError && typeof d.message.content === 'string') {
          const check = JSON.parse(d.message.content)
          if (check.passed) verified.add(check.plugin.id + '@' + check.plugin.version)
        }
        if (d.error?.code === 'EX-MANIFEST_INVALID' && ++invalid >= 4) finish('repeated-manifest-failure')
        if (d.error || name === 'plugin_verify' || name === 'plugin_install') {
          const line = JSON.stringify(d.message.content).slice(0, 700)
          console.log(id, name, d.error?.code ?? 'ok', line)
        }
      }
      if (event.type === 'turn/end') {
        stats.errorCode = d.errorCode
        finish(d.reason)
      }
    })
    await rt.agents.followup({ agent_id, content: [{ type: 'text', text: prompt }] })
    let timer
    try {
      stats.reason = await Promise.race([done, new Promise(resolve => { timer = setTimeout(() => resolve('timeout'), 360000) })])
    } finally { clearTimeout(timer) }
    if (['timeout', 'repeated-manifest-failure'].includes(stats.reason)) await rt.agents.cancel({ agent_id, cause: 'user' })
    stats.verified = [...verified]
    stats.installed = rt.plugins.studio.list()
    writeFileSync(join(report, 'response.txt'), answer)
    cpSync(workspace, join(report, 'workspace'), { recursive: true })
    for (const entry of rt.plugins.list()) {
      if (!entry.contributes.studio) continue
      await rt.plugins.source(entry)
      cpSync(entry.installPath, join(report, entry.id + '@' + entry.version), { recursive: true })
    }
    console.log('END', id, stats.reason, stats.errorCode ?? '', stats.installed, stats.input, stats.output)
    const installed = stats.installed[0]
    if (stats.reason !== 'completed' || stats.installed.length !== 1 ||
        !verified.has(installed.id + '@' + installed.version)) process.exitCode = 1
  } finally {
    writeFileSync(join(report, 'result.json'), JSON.stringify(stats, null, 2))
    off?.()
    await rt?.dispose()
    unregister()
    services.dispose()
    rmSync(root, { recursive: true, force: true, maxRetries: 4 })
  }
}
