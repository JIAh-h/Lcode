import { readFile, mkdir, writeFile, rename, rm, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { readFileSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { normalizePath } from '@lcode/util'
import type { ToolExecution } from '@lcode/tools'
import { ServiceGraph, keyOf, validatePayload } from './service-graph.ts'
import type { PluginManifest } from '@lcode/plugin-manifest'
import { studioCatalog, type StudioContext, type StudioRef, type StudioSlot, type StudioValues, type StudioSnapshot, type UsageRow, type StudioEffect, type ServiceRequest } from '@lcode/plugin-sdk'
import { checkStudioAction, checkStudioProvider, renderStudio, runStudioAction, validateSetting, values } from './studio-vm.ts'
import type { PluginLifecycleTarget } from './lifecycle.ts'

export { studioCatalog }
export type { StudioRef, StudioSnapshot, StudioSlot, UsageRow, StudioEffect }
type Data = { bindings?: Record<string, string>; config: StudioValues; storage: StudioValues; media: StudioValues }
type Guest = { manifest: PluginManifest; source: string; data: Data; last?: string[]; cancel: AbortController }
export type StudioIO = (effect: Exclude<StudioEffect, { op: 'save' }>, signal: AbortSignal, path: string[], execution?: ToolExecution) => Promise<unknown>
const blank = (): Data => ({ config: {}, storage: {}, media: {} })

export function permissionsOf(m: PluginManifest): string[] {
  const p = m.permissions
  return [...(m.contributes.studio?.grants ?? []),
    ...(m.contributes.studio?.provides ?? []).map(c => '提供 ' + keyOf(c) + '@' + c.version),
    ...(m.contributes.studio?.requires ?? []).map(c => '依赖 ' + keyOf(c) + '@' + c.version + (c.optional ? '（可选）' : '')), ...(p.spawn?.allow ?? []).map(x => 'check · ' + x),
    ...(p.fs?.read ?? []).map(x => 'read · ' + x), ...(p.network?.domains ?? []).map(x => 'fetch · ' + x)]
}

function context(g: Guest, slot: StudioContext['slot'], usage: UsageRow[]) {
  const { grants } = g.manifest.contributes.studio!
  return { slot, today: new Date().toLocaleDateString('sv-SE'), config: g.data.config,
    storage: grants.includes('storage') ? g.data.storage : {}, usage: grants.includes('usage') ? usage : [] }
}

async function snapshot(g: Guest, usage: UsageRow[]): Promise<StudioSnapshot> {
  const { id, version, name, contributes } = g.manifest
  const views: StudioSnapshot['views'] = {}
  for (const slot of contributes.studio!.slots) {
    const view = await renderStudio(g.source, context(g, slot, usage))
    if ((view.nodes.some(n => n.type === 'media') || view.background) && !contributes.studio!.grants.includes('media')) throw Error('需要 media 权限')
    if (view.background && slot !== 'theme') throw Error('仅 theme 可设背景')
    const file = view.background && g.data.media[view.background.key]
    views[slot] = typeof file === 'string' ? { ...view, mediaUrl: pathToFileURL(file).href } : view
  }
  return { id, version, name, views, config: g.data.config, permissions: permissionsOf(g.manifest) }
}

/** 只有已声明的请求才能到达宿主。授权与实际执行仍由宿主逐次处理。 */
function checkEffect(m: PluginManifest, effect: StudioEffect) {
  const p = m.permissions
  const grants = m.contributes.studio!.grants
  switch (effect.op) {
    case 'git':
      if (effect.value === 'status' && grants.includes('git')) return
      break
    case 'check':
      if (p.spawn?.allow?.includes(effect.value) && !effect.value.includes('..')) return
      break
    case 'read':
      if (p.fs?.read?.includes(effect.value) && /^[\w.-]+(?:\/[\w.-]+)*$/.test(effect.value) && !effect.value.split('/').some(s => /^\.+$/.test(s))) return
      break
    case 'fetch': {
      const url = new URL(effect.value)
      if (url.protocol === 'https:' && !url.username && !url.password && p.network?.domains?.includes(url.host)) return
      break
    }
    default:
      if (grants.includes(effect.op === 'save' ? 'storage' : effect.op)) return
  }
  throw Error('未授权的插件能力 · ' + effect.op)
}

/** 只保留当前激活版本及资源。用量来自会话事件，插件配置和私有数据不改写包快照。 */
export class StudioHost {
  private active = new Map<string, Guest>()
  private pending = new Set<Guest>()
  constructor(private readonly home: string) {}

  private file(ref: StudioRef) {
    return normalizePath(join(this.home, 'plugin-data', ref.id, ref.version + '.json'))
  }
  private async persist(g: Guest, data: Data) {
    const file = this.file(g.manifest)
    await mkdir(dirname(file), { recursive: true })
    const tmp = file + '.' + randomUUID() + '.tmp'
    try {
      await writeFile(tmp, JSON.stringify(data), { flag: 'wx', mode: 0o600 })
      g.cancel.signal.throwIfAborted()
      await rename(tmp, file)
      g.data = data
    } finally { await rm(tmp, { force: true }) }
  }

  async preview(target: PluginLifecycleTarget) {
    const g = await this.prepare(target, true)
    return snapshot(g, [])
  }

  async prepare(target: PluginLifecycleTarget, preview = false, staged = false): Promise<Guest> {
    const { manifest, entryPath } = target
    if (!manifest.contributes.studio || (await stat(entryPath)).size > studioCatalog('').limits.entryBytes) throw Error('SDK 或入口大小不支持')
    const source = await readFile(entryPath, 'utf8')
    if (manifest.contributes.studio.provides?.length) await checkStudioProvider(source)
    if (manifest.contributes.studio.actions?.length && (preview || staged)) await checkStudioAction(source)
    let data = blank()
    if (preview) return { manifest, source, data, cancel: new AbortController() }
    try {
      const saved = JSON.parse(await readFile(this.file(manifest), 'utf8'))
      const bindings: Record<string, string> = {}
      for (const c of manifest.contributes.studio.requires ?? []) {
        const id = saved.bindings?.[keyOf(c)]
        if (typeof id === 'string') bindings[keyOf(c)] = id
      }
      data = { bindings, config: values(saved.config), storage: values(saved.storage), media: values(saved.media) }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
      const prior = this.active.get(manifest.id)
      if (prior) data = { bindings: { ...prior.data.bindings }, config: { ...prior.data.config }, storage: {}, media: manifest.contributes.studio.grants.includes('media') ? { ...prior.data.media } : {} }
    }
    const g = { manifest, source, data, cancel: new AbortController() }
    const checked = await snapshot(g, [])
    if (staged) {
      for (const view of Object.values(checked.views)) for (const node of view.nodes) {
        if (node.key && ['input','number','range','select','toggle'].includes(node.type) && Object.hasOwn(data.config,node.key))
          validateSetting(node, data.config[node.key])
      }
    }
    if (!staged) await this.persist(g, data)
    return g
  }

  /** Resolve saved bindings without running any candidate code or copying private settings into the plan. */
  async reviewExchange(manifests: PluginManifest[], stop: StudioRef[], choices: Record<string, Record<string,string>>) {
    const active = [...this.active.values()]
    const removed = new Set([...stop.map(r => r.id), ...manifests.map(m => m.id)])
    const prior = new ServiceGraph(active)
    const nodes = active.filter(g => !removed.has(g.manifest.id)).map(({ manifest, data }) => ({ manifest, data }))
    for (const manifest of manifests) {
      let bindings = this.active.get(manifest.id)?.data.bindings
      try { bindings = JSON.parse(await readFile(this.file(manifest), 'utf8')).bindings }
      catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err }
      nodes.push({ manifest, data: { ...blank(), bindings: { ...bindings, ...choices[manifest.id] } } })
    }
    const graph = new ServiceGraph(nodes)
    const issues: string[] = [], links: string[] = [], order: string[] = []
    const options: {id:string; key:string; candidates:string[]; selected:string}[] = []
    const visited = new Set<string>()
    const visit = (n: typeof nodes[number]) => {
      const id = n.manifest.id
      if (visited.has(id)) return
      visited.add(id)
      const old = this.active.get(id)
      const error = graph.diagnose(n)
      if (error && (removed.has(id) || !old || prior.diagnose(old) !== error)) issues.push(id + ' · ' + error)
      const previous = old && prior.inspect(old).requires
      for (const edge of graph.inspect(n).requires) {
        if (!edge.fixed && edge.candidates.length>1)
          options.push({id,key:edge.key,candidates:edge.candidates,selected:edge.selected})
        const from = previous?.find(e => e.key === edge.key)?.provider
        if (removed.has(id) || from !== edge.provider || removed.has(edge.provider)) {
          links.push(id + ' · ' + edge.key + '@' + edge.version + ' → ' + (edge.provider || edge.error) + (edge.optional ? '（可选）' : ''))
          if (edge.optional && edge.error && !edge.error.startsWith('缺少提供方')) issues.push(id + ' · ' + edge.error)
        }
        const provider = nodes.find(x => x.manifest.id === edge.provider)
        if (provider) visit(provider)
      }
      if (removed.has(id)) order.push(id)
    }
    nodes.forEach(visit)
    return { issues, links, order, options }
  }

  async stageExchange(targets: PluginLifecycleTarget[], choices: Record<string,Record<string,string>>) {
    const prepared: Guest[] = []
    for (const t of targets) {
      const g = await this.prepare(t, false, true)
      g.data.bindings = { ...g.data.bindings, ...choices[t.manifest.id] }
      prepared.push(g)
    }
    const created: string[] = []
    const discard = async () => { for (const path of created) await rm(path, { force: true }) }
    try {
      for (const g of prepared) {
        const file = this.file(g.manifest)
        await mkdir(dirname(file), { recursive: true })
        try {
          await writeFile(file, JSON.stringify(g.data), { flag: 'wx', mode: 0o600 })
          created.push(file)
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
          const saved = JSON.parse(await readFile(file, 'utf8'))
          if (JSON.stringify(saved.bindings ?? {}) !== JSON.stringify(g.data.bindings)) throw Error('已有不同服务绑定，请先检查已有版本')
        }
      }
    } catch (e) { await discard(); throw e }
    return { discard, activate: () => { for (const g of prepared) this.commit(g) } }
  }

  commit(g: Guest) {
    this.active.get(g.manifest.id)?.cancel.abort()
    this.active.set(g.manifest.id, g)
  }
  stop(ref: StudioRef) {
    const g = this.active.get(ref.id)
    if (g?.manifest.version !== ref.version) return
    g.cancel.abort()
    this.active.delete(ref.id)
  }
  // 仅由安装器卸载成功后调用，保留其他版本以及用户选择的原始文件。
  async forget(ref: StudioRef) { await rm(this.file(ref), { force: true }) }
  close() { for (const g of this.active.values()) this.stop(g.manifest) }
  list() { return [...this.active.values()].map(({ manifest: m }) => ({ id: m.id, version: m.version, grants: m.contributes.studio!.grants, permissions: permissionsOf(m) })) }
  private graph() { return new ServiceGraph([...this.active.values()]) }
  /** 仅固定此动作可达的服务图。无关插件的启停不会使授权失效。 */
  automationPlan(ref: StudioRef, name: string) {
    const g = this.get(ref)
    const action = g.manifest.contributes.studio!.actions?.find(a => a.name === name)
    if (!action) throw Error('未找到自动化动作')
    const graph = this.graph()
    const plugins: string[] = []
    const digest = createHash('sha256')
    const visit = (path: Guest[]) => {
      const node = path.at(-1)!
      const id = node.manifest.id + '@' + node.manifest.version
      if (plugins.includes(id)) return
      plugins.push(id)
      // 桌面与 CLI 可能同时运行。另一进程改过配置或绑定时不能沿用旧的内存图。
      const saved = JSON.parse(readFileSync(this.file(node.manifest), 'utf8')) as Data
      if (JSON.stringify([saved.bindings ?? {}, saved.config]) !== JSON.stringify([node.data.bindings ?? {}, node.data.config]))
        throw Error('服务配置已在其他进程中变化，请重新载入插件')
      digest.update(JSON.stringify([node.manifest, node.source, node.data.bindings ?? {}, node.data.config]))
      for (const dep of node.manifest.contributes.studio!.requires ?? []) {
        const edge = graph.resolve(path, keyOf(dep))
        if (edge) visit([...path, edge.provider])
      }
    }
    visit([g])
    if (g.manifest.contributes.studio!.grants.includes('ui')) throw Error('界面插件需要前台逐次确认，不能加入后台自动化')
    const effects = action.mode === 'query' ? [] : [
      ...(g.manifest.contributes.studio!.grants.includes('git') ? ['git'] : []),
      ...(g.manifest.permissions.spawn?.allow ?? []),
    ]
    return { mode: action.mode, plugins, effects, fingerprint: digest.digest('hex') }
  }

  async automate(ref: StudioRef, name: string, input: string, fingerprint: string, io: StudioIO,
    signal: AbortSignal, charge: (label: string) => void) {
    const plan = this.automationPlan(ref, name)
    if (plan.fingerprint !== fingerprint) throw Error('插件或服务绑定已变化')
    const g = this.get(ref)
    const ctx = { ...context(g, 'agent', []), input, storage: {} }
    return this.run(g, ctx, name, io, AbortSignal.any([g.cancel.signal, signal]), plan.mode, undefined, charge)
  }
  actions() {
    const graph = this.graph()
    return [...this.active.values()].flatMap(g => {
      const issue = graph.diagnose(g)
      const m = g.manifest
      return (m.contributes.studio!.actions ?? []).map(a =>
        ({ id: m.id, version: m.version, ...a, ...(issue ? { unavailable: issue } : {}) }))
    })
  }
  services(ref: StudioRef) {
    const g = this.get(ref)
    return { ...this.graph().inspect(g), ...(g.last ? { last: [...g.last] } : {}) }
  }
  async bind(ref: StudioRef, key: string, provider: string) {
    const g = this.get(ref)
    const dep = this.services(ref).requires.find(x => x.key === key)
    if (!dep || dep.fixed || (provider && !dep.candidates.includes(provider))) throw Error('提供方不兼容或已被指定')
    if (this.pending.has(g)) throw Error('已有操作正在运行')
    this.pending.add(g)
    try {
      const bindings = { ...g.data.bindings, [key]: provider }
      await this.persist(g, { ...g.data, bindings })
      delete g.last
    } finally { this.pending.delete(g) }
  }
  private get(ref: StudioRef) {
    const g = this.active.get(ref.id)
    if (!g || g.manifest.version !== ref.version) throw Error('插件未启用或已切换版本')
    return g
  }
  async view(ref: StudioRef, usage: UsageRow[] = []) {
    const result = await snapshot(this.get(ref), usage)
    const services = this.services(ref)
    if (services.provides.length || services.requires.length) result.services = services
    return result
  }

  async change(ref: StudioRef, slot: StudioSlot, key: string, value: unknown, pick: () => Promise<string | undefined>) {
    const g = this.get(ref)
    if (this.pending.has(g)) throw Error('已有操作正在运行')
    this.pending.add(g)
    try { await this.update(g, slot, key, value, pick) }
    finally { this.pending.delete(g) }
  }

  private async update(g: Guest, slot: StudioSlot, key: string, value: unknown, pick: () => Promise<string | undefined>) {
    const n = (await snapshot(g, [])).views[slot]?.nodes?.find(node => node.key === key)
    if (!n) throw Error('未声明的配置')
    const data = { ...g.data }
    if (n.type === 'media') {
      const path = await pick()
      if (!path) return
      if (!/\.(png|jpg|jpeg|webp|gif|mp4|webm)$/i.test(path)) throw Error('不支持的媒体格式')
      data.media = values({ ...data.media, [key]: normalizePath(path) })
      value = '已选择'
    } else validateSetting(n, value)
    data.config = values({ ...data.config, [key]: value })
    await snapshot({ ...g, data }, [])
    await this.persist(g, data)
  }

  async act(ref: StudioRef, slot: StudioSlot, name: string, usage: UsageRow[], io: StudioIO) {
    const g = this.get(ref)
    return this.run(g, context(g, slot, usage), name, io, g.cancel.signal)
  }

  async invoke(ref: StudioRef, mode: 'query' | 'check', name: string, input: string, usage: UsageRow[], io: StudioIO, signal: AbortSignal, execution?: ToolExecution) {
    const g = this.get(ref)
    if (!g.manifest.contributes.studio!.actions?.some(a => a.name === name && a.mode === mode)) throw Error('未声明此对话动作')
    if (input.length > 4096) throw Error('插件输入过长')
    const ctx = { ...context(g, 'agent', usage), input }
    return this.run(g, ctx, name, io, AbortSignal.any([g.cancel.signal, signal]), mode, execution)
  }

  private async run(g: Guest, ctx: StudioContext, name: string, io: StudioIO, signal: AbortSignal, mode?: 'query' | 'check', execution?: ToolExecution,
    charge?: (label: string) => void) {
    signal.throwIfAborted()
    if (this.pending.has(g)) throw Error('已有操作正在运行')
    this.pending.add(g)
    try {
      if (ctx.slot !== 'agent' && ctx.slot !== 'service') {
        const view = (await snapshot(g, ctx.usage)).views[ctx.slot]
        if (!view?.nodes.some(n => n.type === 'button' && n.action === name)) throw Error('未注册的按钮')
        signal.throwIfAborted()
      }
      const graph = this.graph()
      const trace: string[] = []
      const limits = studioCatalog('').limits
      let effects = 0
      const dispatch = async (path: Guest[], level: typeof mode, abort: AbortSignal, scope: ToolExecution | undefined,
        effect: StudioEffect | ServiceRequest): Promise<unknown> => {
        abort.throwIfAborted()
        if (++effects > limits.chainEffects) throw Error('服务链操作总数超限')
        if (charge) {
          if (!['git', 'check', 'service'].includes(effect.op)) throw Error('自动化禁止此操作 · ' + effect.op)
          charge(effect.op === 'service' ? keyOf(effect) : effect.op)
        }
        if (effect.op === 'service') {
          const binding = graph.resolve(path, keyOf(effect))
          if (!binding) return null
          const { provider, spec } = binding
          const id = provider.manifest.id + '@' + provider.manifest.version + ' · ' + keyOf(spec)
          if (level === 'query' && spec.mode !== 'query') throw Error('查询不能调用检查服务')
          validatePayload(spec.input, effect.input, '输入')
          const execute = async (child?: ToolExecution) => {
            const deadline = AbortSignal.timeout(limits.serviceTimeoutMs)
            const combined = AbortSignal.any([abort, provider.cancel.signal, deadline, ...(child ? [child.signal] : [])])
            combined.throwIfAborted()
            const next = [...path, provider]
            // 新堆只拿声明过的值。既不继承调用方私有数据，也不暴露提供方的用量或配置。
            const serviceContext: StudioContext = { slot: 'service', today: ctx.today, usage: [], config: {}, storage: {} }
            const result = await interruptible(combined, runStudioAction(provider.source, serviceContext, effect,
              op => dispatch(next, spec.mode, combined, child, op)))
            combined.throwIfAborted()
            return validatePayload(spec.output, result, '输出')
          }
          try {
            const result = scope ? await scope.child(id, spec.mode === 'query' ? 'read' : 'check', execute) : await execute()
            trace.push(id + ' · 完成')
            return result
          } catch (err) {
            trace.push(id + ' · 未完成')
            throw err
          }
        }
        if (effect.op === 'ui' && (level !== 'check' || path.length !== 1)) throw Error('界面操作仅允许顶层检查动作')
        if (level === 'query' || (level === 'check' && !['git', 'read', 'check', 'save', 'ui'].includes(effect.op)) ||
            (path.length > 1 && !['git', 'check', 'read'].includes(effect.op))) throw Error('对话动作禁止此操作')
        for (const owner of path) checkEffect(owner.manifest, effect)
        if (effect.op === 'save') {
          const data = { ...g.data, storage: values(effect.value) }
          await snapshot({ ...g, data }, ctx.usage)
          abort.throwIfAborted()
          await this.persist(g, data)
          return true
        }
        const result = await io(effect, abort, path.map(p => p.manifest.id + '@' + p.manifest.version), scope)
        abort.throwIfAborted()
        return result
      }
      const problem = graph.diagnose(g)
      if (problem) throw Error(problem)
      try {
        const output = await interruptible(signal, runStudioAction(g.source, ctx, name,
          effect => dispatch([g], mode, signal, execution, effect)))
        signal.throwIfAborted()
        if (typeof output !== 'string') throw Error('动作结果须为文本')
        return output
      } finally {
        if (g.manifest.contributes.studio!.requires?.length) g.last = [...trace]
      }
    } finally { this.pending.delete(g) }
  }
}

/** 等待中的授权或外部操作可能不响应信号。终止等待，迟到的结果不能继续调度。 */
function interruptible<T>(signal: AbortSignal, task: Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(Object.assign(new Error(signal.reason?.name === 'TimeoutError' ? '服务超时' : '插件操作已取消'),
      { code: signal.reason?.name === 'TimeoutError' ? 'ET-TIMEOUT' : 'ET-ABORTED' }))
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) abort()
    task.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}
