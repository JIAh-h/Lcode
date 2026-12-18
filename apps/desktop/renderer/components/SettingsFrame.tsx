import { useEffect, useRef, useState, type ReactNode } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { t } from '../i18n/index.ts'
import { Glyph } from './WorkspaceArt.tsx'

const sections = [
  ['个人', [
    ['general','常规','general language 语言 中文 english 启动 隐私','M4 6h16M4 12h16M4 18h16M8 4v4m8 2v4m-6 2v4'],
    ['appearance','外观','appearance theme 浅色 深色 主题 强调色 字体 字号 系统 diff','M12 3a9 9 0 1 0 0 18c4 0-1-6 4-6h2c6 0 3-12-6-12ZM7 12h.1M10 8h.1M15 8h.1'],
    ['keys','键盘快捷键','keyboard shortcut 热键 快捷方式 ctrl','M2 5h20v14H2ZM6 10h.1M10 10h.1M14 10h.1M18 10h.1M8 15h8'],
    ['account','账户','account 用户 登录 账号 资料','M16 8a4 4 0 1 1-8 0 4 4 0 1 1 8 0ZM4 21a8 7 0 0 1 16 0'],
    ['about','关于与更新','about update 版本 检查更新','M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0ZM12 11v5M12 7v.5'],
  ]],
  ['模型', [
    ['providers','模型','model provider api key 密钥 供应商 默认 编排 router openai anthropic 语义索引 embedding code_search 上下文 接口','M12 2 21 7v10l-9 5-9-5V7ZM3 7l9 5 9-5M12 12v10'],
    ['agentPresets','Agent 预设','agent preset 智能体 角色 工具','M4 7h16v13H4ZM12 3v4M9 12v2m6-2v2M2 11v5m20-5v5'],
  ]],
  ['扩展', [
    ['skills','技能','skill 指令','m12 2 2.7 7.3L22 12l-7.3 2.7L12 22l-2.7-7.3L2 12l7.3-2.7Z'],
    ['plugins','插件','plugin 扩展 extension','M4 4h6v6H4ZM14 4h6v6h-6ZM4 14h6v6H4ZM17 14v6m-3-3h6'],
    ['webSearch','网页搜索','web search 联网 搜索引擎 api key','M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0Zm-2 5 6 6'],
    ['mcp','MCP 服务','mcp server stdio 服务器','M6 8h12v4a6 6 0 0 1-12 0ZM9 3v5m6-5v5m-3 10v4'],
  ]],
  ['权限', [
    ['perm','权限预设','permission sandbox 沙箱 安全 审批 完全访问 只读','M12 2 4 5v6c0 5 4 9 8 11 4-2 8-6 8-11V5ZM8 12l3 3 5-6'],
    ['trust','工作区信任','workspace trust 安全 文件夹','M3 5h7l2 3h9v11H3ZM9 13l2 2 4-4'],
    ['network','网络访问','network 域名 联网 审计','M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0ZM3 12h18M12 3q-8 9 0 18 8-9 0-18'],
  ]],
  ['记忆与历史', [
    ['memory','记忆','memory 用户 偏好','M12 6Q8 3 2 5v14q6-2 10 1 4-3 10-1V5Q16 3 12 6v14'],
    ['export','导出','export jsonl 备份','M12 3v12m-5-5 5 5 5-5M4 16v5h16v-5'],
    ['archive','归档与回收站','archive trash 恢复 删除 历史','M3 4h18v5H3Zm2 5v11h14V9M10 13h4'],
  ]],
] as const

export function matchingSettings(query: string) {
  const terms = query.toLowerCase().trim().split(/\s+/)
  return sections.map(([group, items]) => ({
    group,
    items: items.filter(([id, label, aliases]) => {
      const index = [group, t(group), id, label, t(label), aliases].join(' ').toLowerCase()
      return terms.every(term => index.includes(term))
    }),
  })).filter(section => section.items.length)
}

export function SettingsFrame({ children }: { children: (id: string) => ReactNode }) {
  const navigate = useNavigate()
  const location = useLocation()
  const requested = (location.state as { sec?: string } | null)?.sec
  const initial = sections.some(([, rows]) => rows.some(([id]) => id === requested)) ? requested! : 'providers'
  const [active, setActive] = useState(initial)
  const [query, setQuery] = useState('')
  const input = useRef<HTMLInputElement>(null)
  const dialog = useRef<HTMLDivElement>(null)
  const nav = useRef<HTMLElement>(null)
  const main = useRef<HTMLElement>(null)
  const results = matchingSettings(query)
  const close = () => {
    if (window.history.state?.idx > 0) navigate(-1)
    else navigate('/', { replace: true })
  }
  useEffect(() => { input.current?.focus() }, [])
  useEffect(() => { setActive(initial); setQuery('') }, [initial, location.key])
  useEffect(() => {
    main.current?.scrollTo(0, 0)
    nav.current?.querySelector('[aria-current]')?.scrollIntoView({ block: 'nearest' })
  }, [active])
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || document.querySelector('.pickmenu.portal')) return
      const nested = dialog.current?.querySelector<HTMLElement>('.overlay, .modal-mask')
      if (event.key === 'Tab') {
        const scope = nested ?? dialog.current
        if (!scope) return
        const controls = Array.from(scope.querySelectorAll<HTMLElement>(
          'button:enabled, input:enabled, textarea:enabled, select:enabled, a[href], summary, [tabindex="0"]'
        )).filter(item => item.getClientRects().length && item.tabIndex >= 0)
        const first = controls[0]
        const last = controls.at(-1)
        if (!scope.contains(document.activeElement) || document.activeElement === (event.shiftKey ? first : last)) {
          event.preventDefault()
          const target = event.shiftKey ? last : first
          target?.focus()
        }
        return
      }
      if (nested || document.querySelector('.overlay, .modal-mask')) return
      if ((event.ctrlKey || event.metaKey) && ['k','f'].includes(event.key.toLowerCase())) {
        event.preventDefault()
        input.current?.focus()
        input.current?.select()
      } else if (event.key === 'Escape') {
        if (query) { setQuery(''); input.current?.focus() }
        else close()
      }
    }
    document.addEventListener('keydown', key)
    return () => document.removeEventListener('keydown', key)
  })
  const select = (id: string) => {
    setActive(id)
    setQuery('')
    requestAnimationFrame(() => {
      nav.current?.querySelector<HTMLButtonElement>('[aria-current]')?.focus()
      if (id === 'providers' && /索引|embedding|code_search/i.test(query)) {
        main.current?.querySelector('.index-intro')?.scrollIntoView({ block: 'start' })
      }
    })
  }
  return <div className="setmodal-mask" onClick={e => { if (e.target === e.currentTarget) close() }}>
    <div ref={dialog} className="setmodal" role="dialog" aria-modal="true" aria-label={t('设置')}>
      <aside className="setnav">
        <header className="setnav-head">
          <Glyph name="settings" size={19} />
          <span className="setnav-title">{t('设置')}</span>
        </header>
        <div className="settings-filter">
          <Glyph name="search" size={16} />
          <input ref={input} placeholder={t('搜索设置…')} aria-label={t('搜索设置…')} value={query}
            onChange={e => { setQuery(e.target.value); nav.current?.scrollTo(0,0) }}
            onKeyDown={e => {
              if (e.nativeEvent.isComposing) return
              if (e.key === 'Enter' && results[0]) select(results[0].items[0]![0])
              if (e.key === 'ArrowDown') { e.preventDefault(); nav.current?.querySelector('button')?.focus() }
            }} />
          {query ? <button aria-label={t('清除筛选')} onClick={() => { setQuery(''); input.current?.focus() }}>×</button> : <kbd>{/Mac/i.test(navigator.platform) ? '⌘K' : 'Ctrl K'}</kbd>}
        </div>
        <nav className="settings-list" ref={nav} aria-label={t('设置')} onKeyDown={e => {
          if (!['ArrowDown','ArrowUp'].includes(e.key)) return
          e.preventDefault()
          const controls = Array.from(e.currentTarget.querySelectorAll('button'))
          const next = controls.indexOf(e.target as HTMLButtonElement) + (e.key === 'ArrowUp' ? -1 : 1)
          const target = controls[next] ?? input.current
          target?.focus()
        }}>
          {results.map(({group,items}) => <div className="settings-group" key={group}>
            <div className="g">{t(group)}</div>
            {items.map(([id,label,,path]) => <button type="button" key={id} aria-current={active === id ? 'page' : undefined} onClick={() => select(id)}>
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={path} /></svg>
              {t(label)}
            </button>)}
          </div>)}
          {!results.length && <div className="settings-empty" role="status">{t('未找到匹配的设置')}</div>}
        </nav>
      </aside>
      <main className="setmain" ref={main}>
        <div className="setcol" data-section={active}>{children(active)}</div>
      </main>
      <button className="setclose" onClick={close} title={t('关闭（Esc）')} aria-label={t('关闭')}>×</button>
    </div>
  </div>
}
