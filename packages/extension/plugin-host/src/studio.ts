import { readFile, mkdir, writeFile, rename, rm, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { normalizePath } from '@lcode/util'
import type { PluginManifest } from '@lcode/plugin-manifest'
import { studioCatalog, type StudioContext, type StudioRef, type StudioSlot, type StudioValues, type StudioSnapshot, type UsageRow, type StudioEffect } from '@lcode/plugin-sdk'
import { renderStudio, runStudioAction, validateSetting, values } from './studio-vm.ts'
import type { PluginLifecycleTarget } from './lifecycle.ts'

export { studioCatalog }
export type { StudioRef, StudioSnapshot, StudioSlot, UsageRow, StudioEffect }
type Data = { config: StudioValues; storage: StudioValues; media: StudioValues }
type Guest = { manifest: PluginManifest; source: string; data: Data; cancel: AbortController }
export type StudioIO = (effect: Exclude<StudioEffect, { op: 'save' }>, signal: AbortSignal) => Promise<unknown>
const blank = (): Data => ({ config: {}, storage: {}, media: {} })

export function permissionsOf(m: PluginManifest): string[] {
  const p = m.permissions
  return [...(m.contributes.studio?.grants ?? []), ...(p.spawn?.allow ?? []).map(x => 'check · ' + x),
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

  async prepare(target: PluginLifecycleTarget, preview = false): Promise<Guest> {
    const { manifest, entryPath } = target
    if (!manifest.contributes.studio || (await stat(entryPath)).size > studioCatalog('').limits.entryBytes) throw Error('SDK 或入口大小不支持')
    const source = await readFile(entryPath, 'utf8')
    let data = blank()
    if (preview) return { manifest, source, data, cancel: new AbortController() }
    try {
      const saved = JSON.parse(await readFile(this.file(manifest), 'utf8'))
      data = { config: values(saved.config), storage: values(saved.storage), media: values(saved.media) }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
      const prior = this.active.get(manifest.id)
      if (prior) data = { config: { ...prior.data.config }, storage: {}, media: manifest.contributes.studio.grants.includes('media') ? { ...prior.data.media } : {} }
    }
    const g = { manifest, source, data, cancel: new AbortController() }
    await snapshot(g, [])
    await this.persist(g, data)
    return g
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
  actions() {
    return [...this.active.values()].flatMap(({ manifest: m }) =>
      (m.contributes.studio!.actions ?? []).map(a => ({ id: m.id, version: m.version, ...a })))
  }
  private get(ref: StudioRef) {
    const g = this.active.get(ref.id)
    if (!g || g.manifest.version !== ref.version) throw Error('插件未启用或已切换版本')
    return g
  }
  async view(ref: StudioRef, usage: UsageRow[] = []) {
    return snapshot(this.get(ref), usage)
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

  async invoke(ref: StudioRef, mode: 'query' | 'check', name: string, input: string, usage: UsageRow[], io: StudioIO, signal: AbortSignal) {
    const g = this.get(ref)
    if (!g.manifest.contributes.studio!.actions?.some(a => a.name === name && a.mode === mode)) throw Error('未声明此对话动作')
    if (input.length > 4096) throw Error('插件输入过长')
    const ctx = { ...context(g, 'agent', usage), input }
    return this.run(g, ctx, name, io, AbortSignal.any([g.cancel.signal, signal]), mode)
  }

  private async run(g: Guest, ctx: StudioContext, name: string, io: StudioIO, signal: AbortSignal, mode?: 'query' | 'check') {
    signal.throwIfAborted()
    if (this.pending.has(g)) throw Error('已有操作正在运行')
    this.pending.add(g)
    try {
      if (ctx.slot !== 'agent') {
        const view = (await snapshot(g, ctx.usage)).views[ctx.slot]
        if (!view?.nodes.some(n => n.type === 'button' && n.action === name)) throw Error('未注册的按钮')
        signal.throwIfAborted()
      }
      const output = await runStudioAction(g.source, ctx, name, async effect => {
        signal.throwIfAborted()
        if (mode === 'query' || (mode === 'check' && !['read', 'check', 'save'].includes(effect.op))) throw Error('对话动作禁止此操作')
        checkEffect(g.manifest, effect)
        if (effect.op === 'save') {
          const data = { ...g.data, storage: values(effect.value) }
          await snapshot({ ...g, data }, ctx.usage)
          signal.throwIfAborted()
          await this.persist(g, data)
          return true
        }
        const result = await io(effect, signal)
        signal.throwIfAborted()
        return result
      })
      signal.throwIfAborted()
      return output
    } finally { this.pending.delete(g) }
  }
}
