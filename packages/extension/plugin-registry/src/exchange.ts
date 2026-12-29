import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import type { PluginManifest } from '@lcode/plugin-manifest'
import type { openIndexDb } from '@lcode/session-persistence-sqlite'
import { normalizePath } from '@lcode/util'
import type { LocalPluginRegistry, PluginActivationSource } from './index.ts'
import {
  decodeArchive,
  digest,
  encodeArchive,
  refKey,
  type Publisher,
  type PackageSummary,
  type PortableMember,
} from './archive.ts'

type Ref = { id: string; version: string }
type Receipt = PackageSummary & { refs: Ref[] }
type Group = { current: Receipt; history: Receipt[]; dormant: Ref[]; paused: boolean }
type State = { groups: Group[]; owned: string[]; borrowed: Ref[] }
type Db = ReturnType<typeof openIndexDb>
type Choices = Record<string, Record<string, string>>
type Graph = {
  issues: string[]
  links: string[]
  order: string[]
  options: { id: string; key: string; candidates: string[]; selected: string }[]
}
export type ExchangeRequest =
  | { action: 'import'; bytes: Buffer; choices?: Choices }
  | { action: 'remove' | 'rollback' | 'pause' | 'resume'; group: string }
export type ExchangeHost = {
  preview(target: PluginActivationSource): Promise<unknown>
  review(targets: PluginManifest[], stop: Ref[], choices: Choices): Promise<Graph>
  stage(
    targets: PluginActivationSource[],
    stop: Ref[],
    choices: Choices,
  ): Promise<{ activate(): Promise<void>; discard(): Promise<void> }>
  forget(ref: Ref): Promise<void>
}
type Backend = {
  home: string
  db(): Db
  compatible(range: string): void
  hash(path: string): Promise<string>
  enqueue<T>(operation: () => Promise<T>): Promise<T>
}
const empty = (): State => ({ groups: [], owned: [], borrowed: [] })
function getState(db: Db): State {
  const row = db.prepare('SELECT state FROM plugin_receipts WHERE singleton=1').get() as { state: string } | undefined
  return row ? JSON.parse(row.state) : empty()
}
const refs = (g: Group) => [g.current, ...g.history].flatMap((r) => r.refs).concat(g.dormant)
export function assertIndependent(db: Db, id: string) {
  if (getState(db).groups.some((g) => refs(g).some((r) => r.id === id)))
    throw Error('该插件由分享包管理，请前往插件中心操作')
}
const ref = ({ id, version }: Ref) => ({ id, version })
const same = (a: Ref, b: Ref) => refKey(a) === refKey(b)
const newer = (a: string, b: string) => {
  const x = a.split('.').map(Number),
    y = b.split('.').map(Number)
  return (x[0]! - y[0]! || x[1]! - y[1]! || x[2]! - y[2]!) > 0
}
const labels: Record<string, string> = {
  media: '使用所选媒体',
  storage: '保存插件私有数据',
  usage: '读取用量统计',
  notify: '发送通知',
  model: '请求模型',
  git: '读取 Git 变更',
  ui: '请求界面操作',
}
function capabilities(m: Pick<PluginManifest, 'permissions' | 'contributes'>) {
  const p = m.permissions,
    s = m.contributes.studio!
  return [
    ...s.grants.map((g) => labels[g] ?? g),
    ...(p.spawn?.allow ?? []).map((x) => '运行检查 · ' + x),
    ...(p.fs?.read ?? []).map((x) => '读取 · ' + x),
    ...(p.network?.domains ?? []).map((x) => '访问 · ' + x),
    ...(s.provides ?? []).map((x) => '提供 · ' + x.service + '/' + x.method + '@' + x.version),
    ...(s.requires ?? []).map(
      (x) => '调用 · ' + x.service + '/' + x.method + '@' + x.version + (x.optional ? '（可选）' : ''),
    ),
  ]
}

export class PluginExchange {
  constructor(
    private registry: LocalPluginRegistry,
    private io: Backend,
    private host: ExchangeHost,
  ) {}
  catalog() {
    const { groups, owned } = getState(this.io.db())
    return { groups, owned }
  }
  private async read(r: Ref, test = false) {
    const target = await this.registry.activationSource(r)
    if (!target.manifest.contributes.studio) throw Error('旧版插件仅供本机使用')
    if (test) await this.host.preview(target)
    return { manifest: target.manifest, source: await readFile(target.entryPath, 'utf8') }
  }
  fingerprint(bytes: Buffer) {
    return decodeArchive(bytes).fingerprint
  }
  async pack(selection: Ref[], meta: Publisher) {
    if (!selection.length || selection.length > 16) throw Error('请选择 1–16 个插件')
    const { owned } = this.catalog()
    const entries: PortableMember[] = []
    for (const r of selection) {
      if (owned.includes(refKey(r))) throw Error('不可用本机身份重新签发其他作者的插件')
      entries.push(await this.read(r, true))
    }
    return encodeArchive(this.io.home, meta, entries)
  }
  private revision() {
    return digest(
      JSON.stringify([
        getState(this.io.db()),
        this.registry.list().map((p) => [p.id, p.version, p.hash, p.state, p.installedAt]),
      ]),
    )
  }
  private async resolve(request: ExchangeRequest) {
    const revision = this.revision()
    const state = getState(this.io.db())
    const installed = this.registry.list()
    const active = installed.filter((p) => p.state === 'enabled')
    const candidate = request.action === 'import' ? decodeArchive(request.bytes) : undefined
    const key = request.action === 'import' ? candidate!.group : request.group
    const group = state.groups.find((g) => g.current.group === key)
    const rest = state.groups.filter((g) => g !== group)
    const issues: string[] = []
    const fresh: PortableMember[] = []
    if (!candidate && !group) throw Error('该分享包已不存在')
    const old = group?.current
    let receipt: Receipt
    if (candidate) {
      const { members, ...summary } = candidate
      receipt = { ...summary, refs: members.map((m) => ref(m.manifest)) }
      if (old && old.fingerprint !== receipt.fingerprint) throw Error('发布者指纹变化，拒绝覆盖')
      if (old && !receipt.refs.some((r) => newer(r.version, old.refs.find((x) => x.id === r.id)!.version)))
        issues.push('没有更高版本，请使用回退功能切换旧版')
      for (const m of members) {
        const { id, version, engines } = m.manifest
        this.io.compatible(engines.lcode)
        const previous = old?.refs.find((p) => p.id === id)
        if (previous && newer(previous.version, version)) issues.push(id + ' 不能降级，请使用回退功能')
        const owners = state.groups.filter((g) => refs(g).some((p) => p.id === id))
        if (owners.some((g) => g.current.fingerprint !== receipt.fingerprint)) throw Error(id + ' 的发布者指纹不匹配')
        const local = installed.filter((p) => p.id === id)
        const exact = local.find((p) => p.version === version)
        if (local.some((p) => p.state === 'enabled' && !state.owned.includes(refKey(p)) && p.version !== version))
          throw Error(id + ' 已启用本地版本，不能覆盖')
        if (local.some((p) => !p.contributes.studio)) throw Error(id + ' 与旧版插件冲突')
        if (exact) {
          if (JSON.stringify(await this.read(exact)) !== JSON.stringify(m))
            throw Error(refKey(exact) + ' 内容不同，拒绝覆盖同版本')
          if (!owners.length && exact.state !== 'enabled') state.borrowed.push(ref(exact))
        } else {
          if (local.length && !owners.length) throw Error(id + ' 与本地创作冲突，拒绝接管')
          fresh.push(m)
          state.owned.push(refKey(m.manifest))
        }
      }
      rest.push({
        current: receipt,
        paused: false,
        dormant: group?.dormant.filter((x) => !receipt.refs.some((r) => same(x, r))) ?? [],
        history: group ? [old!, ...group.history.filter((h) => h.digest !== receipt.digest)] : [],
      })
    } else if (request.action === 'rollback') {
      const [prior, ...remaining] = group!.history
      if (!prior) throw Error('没有可回退版本')
      receipt = prior
      rest.push({
        current: prior,
        paused: false,
        history: remaining,
        dormant: [...group!.dormant, ...old!.refs.filter((x) => !prior.refs.some((r) => same(r, x)))],
      })
    } else {
      receipt = old!
      if (request.action !== 'remove') {
        if (group!.paused !== (request.action === 'resume')) throw Error('分享包状态已变化')
        rest.push({ ...group!, paused: request.action === 'pause' })
      }
    }
    const remove = request.action === 'remove',
      pause = request.action === 'pause'
    const desired = rest.filter((g) => !g.paused).flatMap((g) => g.current.refs)
    const all = rest.flatMap(refs)
    const targets: PluginManifest[] = []
    const rows = []
    for (const r of receipt.refs) {
      const prior = active.find((p) => p.id === r.id)
      if (remove || pause) {
        const current = installed.find((p) => same(r, p))
        rows.push({
          ...r,
          name: r.id,
          engine: 'SDK 2',
          previous: prior?.version ?? '',
          reused: true,
          permissions: current ? capabilities(current) : [],
          added: [] as string[],
          revoked: [] as string[],
        })
        continue
      }
      const m = fresh.find((m) => same(m.manifest, r))?.manifest ?? (await this.read(r)).manifest
      const perms = capabilities(m)
      const was = prior ? capabilities(prior) : []
      if (desired.some((x) => x.id === r.id && x.version !== r.version))
        issues.push(r.id + ' 被其他分享包锁定在不同版本')
      targets.push(m)
      rows.push({
        ...r,
        name: m.name,
        engine: m.engines.lcode,
        previous: prior?.version ?? '',
        reused: installed.some((p) => same(p, r)),
        permissions: perms,
        added: perms.filter((x) => !was.includes(x)),
        revoked: was.filter((x) => !perms.includes(x)),
      })
    }
    const drop = installed.filter((p) => state.owned.includes(refKey(p)) && !all.some((x) => same(x, p)))
    const stop = active.filter(
      (p) =>
        receipt.refs.some((x) => x.id === p.id) &&
        !desired.some((x) => same(x, p)) &&
        (state.owned.includes(refKey(p)) ||
          state.borrowed.some((x) => same(x, p)) ||
          targets.some((m) => m.id === p.id)),
    )
    const retained = receipt.refs.filter(
      (r) => (remove || pause) && !stop.some((p) => same(p, r)) && !drop.some((p) => same(p, r)),
    )
    state.groups = rest
    state.owned = state.owned.filter((k) => all.some((x) => refKey(x) === k))
    state.borrowed = state.borrowed.filter((r) => all.some((x) => same(r, x)))
    const choices = request.action === 'import' ? (request.choices ?? {}) : {}
    const graph = await this.host.review(targets, stop, choices)
    const options = graph.options.filter((o) => fresh.some((x) => x.manifest.id === o.id))
    for (const [id, bindings] of Object.entries(choices)) {
      for (const [key, to] of Object.entries(bindings)) {
        if (!options.some((o) => o.id === id && o.key === key && o.candidates.includes(to)))
          throw Error('指定的服务提供方不可用')
      }
    }
    issues.push(...graph.issues)
    const change = targets
      .filter((m) => !active.some((p) => same(p, m)))
      .sort((a, b) => graph.order.indexOf(a.id) - graph.order.indexOf(b.id))
    const plan = {
      action: old && candidate ? ('upgrade' as const) : request.action,
      receipt,
      known: !!old,
      rows,
      issues,
      options,
      links: graph.links,
      order: graph.order,
      stop: stop.map(refKey),
      start: change.map(refKey),
      retained: retained.map(refKey),
      remove: drop.map(refKey),
    }
    const seal = digest(JSON.stringify([revision, plan]))
    return { plan: { ...plan, seal }, state, fresh, drop, stop, change, revision, manifests: targets, choices }
  }
  async inspect(request: ExchangeRequest) {
    return (await this.resolve(request)).plan
  }

  /** Only the host holds the original request. Recompute the entire plan under the registry write queue. */
  async apply(request: ExchangeRequest, seal: string) {
    return this.io.enqueue(async () => {
      const result = await this.resolve(request)
      const { plan, state, fresh, drop, stop, change, revision } = result
      if (plan.seal !== seal || plan.issues.length) throw Error(plan.issues.join('\n') || '安装计划已变化，请重新检查')
      const root = normalizePath(resolve(this.io.home, 'plugins'))
      const folders: string[] = []
      const staged = new Map<string, PluginActivationSource & { hash: string; folder: string; manifestHash: string }>()
      let batch: Awaited<ReturnType<ExchangeHost['stage']>> | undefined
      try {
        await mkdir(root, { recursive: true })
        for (const { manifest, source } of fresh) {
          const folder = normalizePath(await mkdtemp(join(root, 'shared-')))
          folders.push(folder)
          const entryPath = normalizePath(join(folder, manifest.entry))
          const json = JSON.stringify(manifest)
          await writeFile(join(folder, 'lcode.json'), json, { flag: 'wx' })
          await writeFile(join(folder, 'package.json'), '{"type":"module"}', { flag: 'wx' })
          await writeFile(entryPath, source, { flag: 'wx' })
          staged.set(manifest.id, {
            folder,
            entryPath,
            manifest,
            manifestHash: digest(json),
            hash: await this.io.hash(folder),
          })
        }
        const targets = []
        for (const m of change) targets.push(staged.get(m.id) ?? (await this.registry.activationSource(m)))
        batch = await this.host.stage(targets, stop, result.choices)
        for (const item of staged.values())
          if ((await this.io.hash(item.folder)) !== item.hash) throw Error('暂存文件已变化')
        const graph = await this.host.review(result.manifests, stop, result.choices)
        if (graph.issues.length || JSON.stringify(graph.links) !== JSON.stringify(plan.links))
          throw Error('依赖已变化，请重新检查')
        const db = this.io.db()
        db.transaction(() => {
          if (this.revision() !== revision) throw Error('安装记录已变化，请重新检查')
          const now = Date.now()
          for (const { manifest: m, manifestHash, hash, folder } of staged.values()) {
            db.prepare(
              "INSERT INTO plugins (id,version,manifest_hash,content_hash,permissions_json,contributes_json,enabled,install_path,source,engines_lcode,installed_at) VALUES (?,?,?,?,?,?,0,?,'local',?,?)",
            ).run(
              m.id,
              m.version,
              manifestHash,
              hash,
              JSON.stringify(m.permissions),
              JSON.stringify(m.contributes),
              folder,
              m.engines.lcode,
              now,
            )
          }
          for (const p of stop)
            db.prepare('UPDATE plugins SET enabled=0,activated_at=NULL WHERE id=? AND version=?').run(p.id, p.version)
          for (const m of change)
            db.prepare('UPDATE plugins SET enabled=1,activated_at=?,granted_at=? WHERE id=? AND version=?').run(
              now,
              now,
              m.id,
              m.version,
            )
          for (const p of drop) {
            if (
              normalizePath(dirname(resolve(p.installPath))) !== root ||
              !normalizePath(resolve(p.installPath)).startsWith(root + '/shared-')
            )
              throw Error('无效的分享包目录')
            db.prepare('DELETE FROM plugins WHERE id=? AND version=?').run(p.id, p.version)
          }
          db.prepare('INSERT OR REPLACE INTO plugin_receipts VALUES (1,?)').run(JSON.stringify(state))
        }).immediate()
      } catch (e) {
        await batch?.discard()
        for (const path of folders) await rm(path, { recursive: true, force: true })
        throw e
      }
      await batch.activate()
      const warnings: string[] = []
      for (const p of drop) {
        try {
          await rm(p.installPath, { recursive: true, force: true })
          await this.host.forget(p)
        } catch {
          warnings.push(refKey(p) + ' 已卸载，本地文件清理未完成')
        }
      }
      return warnings
    })
  }
}
