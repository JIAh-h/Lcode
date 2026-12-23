import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { useLocation } from 'react-router-dom'
import type { StudioNode, StudioSlot, StudioSnapshot } from '../../../../packages/extension/plugin-sdk/src/studio.ts'
import './studio.css'

type Card = StudioSnapshot & { error?: string }
const Studio = createContext<{ cards: Card[]; refresh: () => void }>({ cards: [], refresh: () => {} })

export function StudioProvider({ children }: { children: ReactNode }) {
  const [cards, setCards] = useState<Card[]>([])
  const epoch = useRef(0)
  const refresh = useCallback(() => {
    const ticket = ++epoch.current
    void window.lcode?.studio?.request({ op: 'list' }).then(data => {
      if (ticket === epoch.current && Array.isArray(data)) setCards(data)
    }).catch(err => console.warn('插件视图加载失败', err))
  }, [])
  useEffect(() => {
    refresh()
    const off = window.lcode?.studio?.watch(refresh)
    const timer = setInterval(refresh, 60000)
    return () => { epoch.current++; off?.(); clearInterval(timer) }
  }, [refresh])
  const bg = cards.find(c => c.views?.theme?.mediaUrl)?.views.theme
  return <Studio.Provider value={{ cards, refresh }}>
    {bg?.background && bg.mediaUrl && <div className="studio-wall" aria-hidden="true" style={{ opacity: bg.background.opacity, filter: 'blur(' + bg.background.blur + 'px)' }}>
      {/\.(mp4|webm)$/i.test(bg.mediaUrl) ? <video src={bg.mediaUrl} autoPlay loop muted playsInline /> : <img src={bg.mediaUrl} alt="" />}
    </div>}
    {children}
  </Studio.Provider>
}

export function StudioSlotView({ slot, id, version }: { slot: StudioSlot; id?: string; version?: string }) {
  const { cards } = useContext(Studio)
  return <>{cards.filter(c => (!id || c.id === id && c.version === version) && (c.views?.[slot] || (id && (c.error || (slot === 'settings.section' && c.services))))).map(c =>
    <Panel key={c.id + '@' + c.version} card={c} slot={slot} />)}</>
}

export function StudioPreview({ id, version }: { id: string; version: string }) {
  const [preview, setPreview] = useState<Card>()
  const [error, setError] = useState('')
  useEffect(() => {
    let live = true
    void window.lcode.studio.request({ op: 'preview', id, version })
      .then(x => { if (live) setPreview(x as Card) })
      .catch(err => { if (live) setError(String(err)) })
    return () => { live = false }
  }, [id, version])
  if (!preview) return <div role="status">{error || '正在检查插件…'}</div>
  return <div className="studio-preview">
    <div>预览 · 使用默认配置，操作已禁用</div>
    <small>{preview.permissions.join(' · ') || '无需额外权限'}</small>
    {Object.keys(preview.views).map(k => <Panel key={k} card={preview} slot={k as StudioSlot} preview />)}
  </div>
}

function Panel({ card, slot, preview = false }: { card: Card; slot: StudioSlot; preview?: boolean }) {
  const { pathname } = useLocation()
  const { refresh } = useContext(Studio)
  const [busy, setBusy] = useState(false)
  const [status, setStatus] = useState('')
  const [error, setError] = useState('')
  const view = card.views?.[slot]
  const sessionId = pathname.match(/^\/sessions\/([^/]+)/)?.[1] ?? ''
  const compact = slot === 'sidebar.bottom'
  async function send(msg: Record<string, unknown>) {
    if (preview || busy) return
    setError(''); setStatus(''); setBusy(true)
    try {
      const output = await window.lcode.studio.request({ ...msg, slot, sessionId, id: card.id, version: card.version })
      if (typeof output === 'string') setStatus(output)
    } catch (err) { setError(String(err).replace(/^.*Error: /, '')) }
    finally { setBusy(false); refresh() }
  }
  if (card.error) return <div role="alert">{card.error}</div>
  const services = slot === 'settings.section' ? card.services : undefined
  if (!view && !services) return null
  return <section className={'studio-panel' + (compact ? ' compact' : '')} data-plugin={card.id} data-slot={slot} aria-busy={busy}>
    <header><strong>{card.name}</strong><small>{preview ? slot : 'v' + card.version}</small></header>
    {services && <ServicePanel services={services} disabled={busy || preview}
      bind={(key, provider) => void send({ op: 'bind', key, provider })} />}
    {view?.nodes.map((n, index) => <Control key={index + ':' + (n.key ?? n.action ?? n.type)}
      node={n} disabled={busy || preview} value={card.config[n.key ?? ''] ?? n.value}
      change={value => void send({ op: 'change', key: n.key, value })}
      act={() => void send({ op: 'act', action: n.action })} />)}
    {busy && <small role="status">正在处理…</small>}
    {status && <output>{status}</output>}
    {error && <div role="alert">{error}</div>}
  </section>
}

type Value = string | number | boolean | undefined
function Control({ node: n, disabled, value, change, act }: {
  node: StudioNode; disabled: boolean; value: Value; change: (v: Value) => void; act: () => void
}) {
  const [draft, setDraft] = useState<Value>(value)
  useEffect(() => { setDraft(value) }, [value, disabled])
  const common = { disabled, 'aria-label': n.label, 'data-key': n.key }
  if (n.type === 'text') return <div className="studio-copy">{n.label}</div>
  if (n.type === 'notice') return <div role="status" className="studio-note">{n.label}</div>
  if (n.type === 'stat') return <div className="studio-line"><span>{n.label}</span><strong>{String(n.value ?? '—')}</strong></div>
  if (n.type === 'button') return <button type="button" data-action={n.action} disabled={disabled} onClick={act}>{n.label}</button>
  if (n.type === 'media') return <button type="button" {...common} onClick={() => change(undefined)}>{n.label}{value ? ' · 更换' : ''}</button>
  return <label className="studio-line"><span>{n.label}</span>
    {n.type === 'toggle' ? <input type="checkbox" {...common} checked={!!value} onChange={e => change(e.target.checked)} />
    : n.type === 'select' ? <select {...common} value={String(value ?? '')} onChange={e => change(e.target.value)}>{n.options?.map(v => <option key={v}>{v}</option>)}</select>
    : n.type === 'range' ? <><input {...common} type="range" min={n.min} max={n.max} step={n.step} value={Number(draft ?? n.min)}
        onChange={e => setDraft(e.target.valueAsNumber)} onPointerUp={e => change(e.currentTarget.valueAsNumber)}
        onKeyUp={e => change(e.currentTarget.valueAsNumber)} /><small>{String(draft ?? n.min)}</small></>
    : <input {...common} type={n.type === 'number' ? 'number' : 'text'} min={n.min} max={n.max} step={n.step}
      value={String(draft ?? '')} onChange={e => setDraft(e.target.value)}
      onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur() }}
      onBlur={e => { if (String(value ?? '') !== e.target.value) change(n.type === 'number' ? e.target.valueAsNumber : e.target.value) }} />}
  </label>
}

export function ServicePanel({ services, disabled, bind }: {
  services: NonNullable<StudioSnapshot['services']>
  disabled: boolean
  bind: (key: string, provider: string) => void
}) {
  return <div className="studio-services">
    {services.provides.length > 0 && <div><strong>提供的服务</strong>
      {services.provides.map(key => <code key={key}>{key}</code>)}</div>}
    {services.requires.length > 0 && <strong>依赖服务</strong>}
    {services.requires.map(dep => <div key={dep.key} className="studio-dependency">
      <label className="studio-line">
        <span>{dep.key} <small>v{dep.version}{dep.optional ? ' · 可选' : ''}</small></span>
        {dep.fixed ? <code>{dep.selected}</code> :
          <select disabled={disabled} value={dep.selected} onChange={e => bind(dep.key, e.target.value)}>
            <option value="">{dep.provider && !dep.selected ? '自动 · ' + dep.provider : '自动匹配'}</option>
            {dep.selected && !dep.candidates.includes(dep.selected) &&
              <option value={dep.selected}>{dep.selected}（不可用）</option>}
            {dep.candidates.map(id => <option value={id} key={id}>{id}</option>)}
          </select>}
      </label>
      {dep.error && <div className="studio-note">{dep.error}</div>}
    </div>)}
    {!!services.last?.length && <details><summary>最近一次服务调用</summary>
      {services.last.map((line, index) => <code key={index}>{line}</code>)}</details>}
  </div>
}
