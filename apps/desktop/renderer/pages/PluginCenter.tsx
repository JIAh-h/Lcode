import { useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import type { CenterCatalog, CenterRequest, CenterResult } from '../../electron/plugin-exchange.ts'
import { getLocale, t } from '../i18n/index.ts'
import { appearance } from '../store/appearance.ts'
import { Glyph } from '../components/WorkspaceArt.tsx'
import '../styles/plugin-center.css'

type Review = NonNullable<CenterResult['review']>
type Group = CenterCatalog['groups'][number]
const titles = {
  import: '安装并启用',
  upgrade: '升级并启用',
  rollback: '回退并启用',
  pause: '停用',
  resume: '重新启用',
  remove: '卸载',
}
const tabs = ['已安装', '本地创作', '组合包'] as const
const key = (m: { id: string; version: string }) => m.id + '@' + m.version

function PackageReview({ plan, busy, run }: { plan: Review; busy: boolean; run: (r: CenterRequest) => void }) {
  const { receipt, rows, links, issues, automations } = plan
  const grants = plan.action !== 'remove' && plan.action !== 'pause'
  const added = rows.reduce((n, row) => n + row.added.length, 0)
  const revoked = rows.reduce((n, row) => n + row.revoked.length, 0)
  const cancel = () => run({ op: 'cancel' })
  // Bring changed components to the front. The activation order is shown separately.
  const priority = (row: Review['rows'][number]) => (row.added.length || row.revoked.length ? 0 : 1)
  return (
    <section className="pc-review pc-check" aria-busy={busy}>
      <header>
        <button disabled={busy} onClick={cancel}>
          <Glyph name="arrowLeft" size={16} />
          {t('插件中心')}
        </button>
        <h1>{t('检查变更')}</h1>
      </header>
      <div className="pc-check-body">
        <aside>
          <div className="pc-info">
            <span className="pc-icon">
              <Glyph name={rows.length > 1 ? 'layers' : 'plugins'} size={20} />
            </span>
            <div>
              <h2>{receipt.name}</h2>
              <p>
                {receipt.publisher} · {rows.length} {t('个组件')}
              </p>
            </div>
          </div>
          {receipt.description && <p>{receipt.description}</p>}
          <section className="pc-identity">
            <strong>{t('发布者公钥指纹')}</strong>
            <small className={plan.known ? 'pc-ok' : ''}>{plan.known ? t('已核对原签名') : t('首次导入')}</small>
            <code>{receipt.fingerprint}</code>
            {!plan.known && <p>{t('签名校验通过。署名由作者填写，请与作者核对公钥指纹。')}</p>}
          </section>
          {[
            [t('服务绑定'), links],
            [t('停用'), plan.stop],
            [t('启用顺序'), plan.start],
            [t('保留的组件'), plan.retained],
            [t('删除快照、配置与私有数据'), plan.remove],
            [t('受影响的自动化'), automations],
          ].map(
            ([title, items]) =>
              Array.isArray(items) &&
              !!items.length && (
                <section key={String(title)}>
                  <strong className={items === plan.remove ? 'pc-error' : undefined}>{title}</strong>
                  {items.map((x, i) => (
                    <code key={i}>
                      {items === plan.start && i + 1 + '. '}
                      {x}
                    </code>
                  ))}
                </section>
              ),
          )}
          {!!automations.length && <p>{t('服务版本或配置变化后，相关任务需要重新授权。')}</p>}
        </aside>
        <div className="pc-scroll">
          <h2>{grants ? t('组件与权限') : t('包含的组件')}</h2>
          {grants && (
            <p className="pc-changes">
              {added || revoked ? t('新增 {added} 项，移除 {revoked} 项', { added, revoked }) : t('权限无变化')}
            </p>
          )}
          {plan.options.map((o) => (
            <label key={o.id + o.key}>
              {o.id} · {o.key}
              <select
                aria-label={o.key}
                disabled={busy}
                value={o.selected}
                onChange={(e) =>
                  run({
                    op: 'choose',
                    token: plan.token,
                    id: o.id,
                    key: o.key,
                    provider: e.target.value,
                  })
                }
              >
                <option disabled value="">
                  {t('选择服务提供方')}
                </option>
                {o.candidates.map((id) => (
                  <option key={id} value={id}>
                    {id}
                  </option>
                ))}
              </select>
            </label>
          ))}
          {issues.map((text, i) => (
            <p className="pc-error" key={i}>
              {text}
            </p>
          ))}
          {[...rows]
            .sort((a, b) => priority(a) - priority(b))
            .map((row) => (
              <article key={row.id}>
                <strong>{row.name}</strong>{' '}
                <small>
                  {grants && row.previous && row.previous !== row.version ? 'v' + row.previous + ' → ' : ''}
                  {'v' + row.version}
                </small>
                {grants && (
                  <code>
                    {row.id} · Lcode {row.engine}
                  </code>
                )}
                {grants && row.reused && <small>{t('复用本机快照')}</small>}
                {grants && (
                  <ul>
                    {row.permissions.length ? (
                      [...row.added, ...row.permissions.filter((x) => !row.added.includes(x))].map((x, i) => (
                        <li key={i}>
                          {row.added.includes(x) && <b>{t('新增')}</b>}
                          {t(x)}
                        </li>
                      ))
                    ) : (
                      <li>{t('无需外部权限')}</li>
                    )}
                    {row.revoked.map((x, i) => (
                      <li key={'r' + i}>
                        <b className="pc-revoked">{t('移除')}</b>
                        {t(x)}
                      </li>
                    ))}
                  </ul>
                )}
              </article>
            ))}
        </div>
      </div>
      <footer>
        {busy && <p role="status">{t('处理中…')}</p>}
        <button disabled={busy} onClick={cancel}>
          {t('取消')}
        </button>
        <button
          disabled={busy || !!issues.length}
          className={plan.action === 'remove' ? 'pc-danger' : 'pc-primary'}
          onClick={() => run({ op: 'apply', token: plan.token })}
        >
          {t(titles[plan.action])}…
        </button>
      </footer>
    </section>
  )
}

export function PluginCenter() {
  const navigate = useNavigate()
  const [catalog, setCatalog] = useState<CenterCatalog>()
  const [review, setReview] = useState<Review>()
  const [busy, setBusy] = useState(false)
  const [query, setQuery] = useState('')
  const [tab, setTab] = useState<(typeof tabs)[number]>('已安装')
  const [selected, setSelected] = useState<string[]>([])
  const [meta, setMeta] = useState({
    name: '',
    publisher: '',
    description: '',
  })
  const [error, setError] = useState('')
  const [message, setMessage] = useState('')
  const list = useRef<HTMLDivElement>(null)
  const bridge = window.lcode.plugins
  const settings = (plugin?: string) => navigate('/settings', { state: { sec: 'plugins', plugin } })
  const create = () => navigate('/', { state: { createPlugin: true } })
  const refresh = () =>
    bridge
      .catalog()
      .then(setCatalog)
      .catch((e) => setError(String(e)))
  useEffect(() => {
    void refresh()
    let timer: ReturnType<typeof setTimeout>
    const off = bridge.onChange(() => {
      clearTimeout(timer)
      timer = setTimeout(refresh, 120)
    })
    return () => {
      clearTimeout(timer)
      off()
    }
  }, [])
  const run = async (req: CenterRequest) => {
    if (busy) return
    setBusy(true)
    setError('')
    setMessage('')
    try {
      const response = await bridge.exchange(req, {
        locale: getLocale(),
        theme: document.documentElement.dataset.theme ?? '',
        accent: appearance().accent,
      })
      setReview(response.review)
      if (response.message) setMessage(response.message)
      if (req.op === 'apply') {
        await refresh()
        setQuery('')
        setTab('已安装')
      }
      if (req.op === 'export' && response.message) setSelected([])
      if (req.op !== 'choose') list.current?.scrollTo(0, 0)
    } catch (e) {
      setError(String(e).replace(/^.*?Error: /, ''))
      setReview(undefined)
    } finally {
      setBusy(false)
    }
  }
  const installLocal = async () => {
    setBusy(true)
    setError('')
    setMessage('')
    try {
      const path = await window.lcode.chooseFolder(t('选择插件文件夹'))
      if (!path) return
      await bridge.install({ path })
      await refresh()
      setMessage(t('插件已安装，尚未启动'))
      setTab('已安装')
      setQuery('')
    } catch (err) {
      setError(String(err))
    } finally {
      setBusy(false)
    }
  }
  if (review)
    return (
      <div className="pc-page" ref={list}>
        <div className="pc-frame">
          <PackageReview plan={review} busy={busy} run={run} />
        </div>
      </div>
    )

  const match = (text: string) => text.toLowerCase().includes(query.trim().toLowerCase())
  const names = new Map(catalog?.items.map((i) => [key(i), i.name]))
  const groups = catalog?.groups ?? []
  const bundles = groups.filter((g) => g.current.refs.length > 1)
  const local = catalog?.items.filter((item) => !item.owned) ?? []
  const choices = local.filter((p) => selected.includes(key(p)))
  const cards = (tab === '组合包' ? bundles : tab === '已安装' ? groups : []).filter((g) =>
    match(
      [g.current.name, g.current.publisher, ...g.current.refs.flatMap((p) => [key(p), names.get(key(p))])].join(' '),
    ),
  )
  const items = (
    tab === '本地创作' ? local.filter((i) => i.studio) : tab === '已安装' ? local.filter((i) => !i.managed) : []
  ).filter((i) => match(i.name + ' ' + key(i)))
  const open = !!(tab === '本地创作' && choices.length)
  function groupCard(g: Group) {
    const { current, paused } = g
    const one = current.refs.length === 1
    const manage = (action: 'pause' | 'resume' | 'remove' | 'rollback') =>
      run({ op: 'manage', group: current.group, action })
    const unavailable = current.refs.some(
      (r) => !catalog?.items.some((p) => key(p) === key(r) && p.active && !p.problem),
    )
    return (
      <article className="pc-card" key={current.group}>
        <div className="pc-info">
          <span className="pc-icon">
            <Glyph name={one ? 'plugins' : 'layers'} size={21} />
          </span>
          <div>
            <h3>
              {current.name}{' '}
              <small>{one ? 'v' + current.refs[0]!.version : current.refs.length + ' ' + t('个组件')}</small>
            </h3>
            <p>
              {current.publisher} · {current.description || current.refs.map((p) => p.id).join(' · ')}
            </p>
          </div>
          <small className={paused ? '' : unavailable ? 'pc-error' : 'pc-ok'}>
            {paused ? t('已停用') : unavailable ? t('需要检查') : t('已启用')}
          </small>
        </div>
        <details>
          <summary>{t('组件与来源')}</summary>
          {current.refs.map((p) => (
            <div className="pc-component" key={p.id}>
              <div>
                <strong>{names.get(key(p))}</strong>
                <code>{key(p)}</code>
              </div>
              <button onClick={() => settings(key(p))}>{t('插件设置')}</button>
            </div>
          ))}
          <small>{t('发布者公钥指纹')}</small>
          <code>{current.fingerprint}</code>
          <small>SHA-256</small>
          <code>{current.digest}</code>
        </details>
        <footer>
          {one && <button onClick={() => settings(key(current.refs[0]!))}>{t('插件设置')}</button>}
          <button onClick={() => manage(paused ? 'resume' : 'pause')}>{paused ? t('启用') : t('停用')}</button>
          {!!g.history.length && <button onClick={() => manage('rollback')}>{t('回退')}</button>}
          <button className="pc-remove" onClick={() => manage('remove')}>
            {t('卸载')}
          </button>
        </footer>
      </article>
    )
  }
  return (
    <div className="pc-page" ref={list}>
      <div className="pc-frame">
        <header className="pc-top">
          <div>
            <h1>{t('插件中心')}</h1>
            <p>{t('管理本机扩展，或导入作者分享的插件与组合包。')}</p>
          </div>
          <div className="pc-actions">
            <button title={t('插件设置')} aria-label={t('插件设置')} onClick={() => settings()}>
              <Glyph name="settings" size={16} />
            </button>
            <button onClick={create}>
              <Glyph name="plus" size={15} />
              {t('创造插件')}
            </button>
            <button disabled={busy} className="pc-primary" onClick={() => run({ op: 'open' })}>
              <Glyph name="download" size={15} />
              {t('导入或升级')}
            </button>
          </div>
        </header>
        {(error || message || busy) && (
          <p role="status" className={'pc-status' + (error ? ' pc-error' : '')}>
            {busy ? t('处理中…') : error || message}
          </p>
        )}
        <div className={'pc-layout' + (open ? ' split' : '')}>
          <section
            className="pc-main"
            ref={(node) => {
              if (node) node.inert = busy
            }}
          >
            <div className="pc-tools">
              <nav>
                {tabs.map((x) => (
                  <button
                    key={x}
                    aria-pressed={x === tab}
                    onClick={() => {
                      setTab(x)
                      setQuery('')
                    }}
                  >
                    {t(x)}
                  </button>
                ))}
              </nav>
              <label>
                <Glyph name="search" size={15} />
                <input
                  placeholder={t('搜索名称或作者')}
                  aria-label={t('搜索插件')}
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                />
              </label>
            </div>
            {tab === '本地创作' && <p className="pc-note">{t('选择本地 SDK 2 插件导出。多选可生成组合包。')}</p>}
            <div className="pc-cards">
              {cards.map(groupCard)}
              {items.map((item) => (
                <article className="pc-card" key={key(item)}>
                  <div className="pc-info">
                    <span className="pc-icon">
                      <Glyph name="build" size={20} />
                    </span>
                    <div>
                      <h3>{item.name}</h3>
                      <p>
                        {key(item)} · {item.studio ? 'SDK 2' : t('旧版插件')}
                      </p>
                    </div>
                    <small className={item.active ? 'pc-ok' : ''}>{item.active ? t('运行中') : t('未启动')}</small>
                  </div>
                  {item.problem && <p className="pc-error">{item.problem}</p>}
                  <footer>
                    {item.studio && tab === '本地创作' && (
                      <label>
                        <input
                          type="checkbox"
                          checked={selected.includes(key(item))}
                          disabled={!!item.problem}
                          onChange={(e) => {
                            const rest = choices.filter((p) => p.id !== item.id).map(key)
                            setSelected(e.target.checked ? [...rest, key(item)] : rest)
                          }}
                        />
                        {t('加入导出')}
                      </label>
                    )}
                    {item.studio && tab === '已安装' && (
                      <button
                        disabled={!!item.problem}
                        onClick={() => {
                          setSelected([key(item)])
                          setTab('本地创作')
                          setQuery('')
                        }}
                      >
                        {t('导出')}
                      </button>
                    )}
                    <button onClick={() => settings(key(item))}>{t('插件设置')}</button>
                  </footer>
                </article>
              ))}
            </div>
            {catalog && !cards.length && !items.length && (
              <div className="pc-empty">
                <span className="pc-icon">
                  <Glyph name={tab === '组合包' ? 'layers' : 'plugins'} size={30} />
                </span>
                <h2>
                  {query
                    ? t('没有匹配的插件')
                    : tab === '组合包'
                      ? t('还没有组合包')
                      : tab === '本地创作'
                        ? t('还没有可导出的创作')
                        : t('从一个插件开始')}
                </h2>
                {!query && (
                  <>
                    <p>{t('可以从文件夹安装本地创作，或导入 .lcode-plugin 和 .lcode-bundle 文件。')}</p>
                    <button onClick={installLocal}>
                      <Glyph name="folder" size={16} />
                      {t('从文件夹安装')}
                    </button>
                  </>
                )}
              </div>
            )}
          </section>
          {open && (
            <form
              className="pc-review"
              onSubmit={(e) => {
                e.preventDefault()
                void run({
                  op: 'export',
                  selection: choices.map(({ id, version }) => ({
                    id,
                    version,
                  })),
                  meta: { ...meta, name: meta.name.trim() || choices[0]!.name },
                })
              }}
            >
              <header>
                <h2>{choices.length > 1 ? t('导出组合包') : t('导出插件')}</h2>
                <button type="button" aria-label={t('取消')} onClick={() => setSelected([])}>
                  <Glyph name="close" size={16} />
                </button>
              </header>
              <div className="pc-scroll">
                {choices.map((p) => (
                  <code key={key(p)}>{key(p)}</code>
                ))}
                <label>
                  {t('名称')}
                  <input
                    maxLength={80}
                    required={choices.length > 1}
                    placeholder={choices.length === 1 ? choices[0]?.name : ''}
                    value={meta.name}
                    onChange={(e) => setMeta({ ...meta, name: e.target.value })}
                  />
                </label>
                <label>
                  {t('发布者')}
                  <input
                    required
                    maxLength={80}
                    value={meta.publisher}
                    onChange={(e) => setMeta({ ...meta, publisher: e.target.value })}
                  />
                </label>
                <label>
                  {t('简介')}
                  <textarea
                    rows={3}
                    maxLength={400}
                    value={meta.description}
                    onChange={(e) => setMeta({ ...meta, description: e.target.value })}
                  />
                </label>
                <p>{t('导出前检查界面和服务入口。仅包含清单、入口脚本和分享信息，请确认源码未写入密钥。')}</p>
              </div>
              <footer>
                <button className="pc-primary" disabled={busy || choices.length > 16}>
                  {t('检查并导出')}
                </button>
              </footer>
            </form>
          )}
        </div>
      </div>
    </div>
  )
}
