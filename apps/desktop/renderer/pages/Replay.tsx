import { useCallback, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import type { SessionEvent } from '@lcode/session'
import { t, useLocale } from '../i18n/index.ts'
import { sessionBridge } from '../store/sessionBridge.ts'
import { compact, elapsed, lanes, matches, outputPreview, projectTrace, turnStatus, type Filter, type TraceRow, type TraceTurn } from '../store/replayTimeline.ts'
import { Glyph } from '../components/WorkspaceArt.tsx'
import { TraceOverview, laneName, rowPreview } from '../components/TraceOverview.tsx'
import { TraceDetails } from '../components/TraceDetails.tsx'
import '../styles/replay.css'

type Line = { turn: TraceTurn; row?: TraceRow }
const lineHeight = 40
const timeOf = (time: number) => new Date(time).toTimeString().slice(0, 8)

function useTrace(sessionId: string) {
  const locale = useLocale()
  const [title, setTitle] = useState('')
  const [events, setEvents] = useState<readonly SessionEvent[]>([])
  const [more, setMore] = useState(false)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    const api = sessionBridge()
    if (!api) {
      setError(t('当前环境没有主进程桥'))
      setLoading(false)
      return
    }
    let alive = true
    let ready = false
    const buffer: SessionEvent[] = []
    const stop = api.onEvent(payload => {
      const item = payload as { session_id?: string; event?: SessionEvent }
      const e = item?.event
      if (item?.session_id !== sessionId || !e || e.type === 'assistant/chunk') return
      if (!ready) buffer.push(e)
      else setEvents(prev => (prev.at(-1)?.seq ?? -1) < e.seq ? [...prev, e] : prev)
    })
    setLoading(true)
    setError('')
    void api.open(sessionId).then(opened => {
      if (!alive) return
      const last = opened.events.at(-1)?.seq ?? -1
      setEvents([...opened.events, ...buffer.filter(e => e.seq > last)])
      ready = true
      setTitle(opened.meta.title || sessionId)
      setMore(!!opened.has_more_events)
    }).catch(err => {
      if (alive) setError(String(err))
    }).finally(() => { if (alive) setLoading(false) })
    return () => { alive = false; stop() }
  }, [sessionId, attempt])

  async function earlier() {
    const api = sessionBridge()
    const first = events[0]
    if (!api || !first || loading) return
    setLoading(true)
    setError('')
    try {
      const page = await api.pageHistory({ session_id: sessionId, before_seq: first.seq })
      const prefix = page.events.filter(e => e.seq < first.seq)
      setEvents(prev => [...prefix, ...prev])
      setMore(page.has_more_events && prefix.length > 0)
    } catch (err) {
      setError(String(err))
    } finally {
      setLoading(false)
    }
  }
  const turns = useMemo(() => projectTrace(events), [events, locale])
  const imported = events.find(e => e.type === 'session/imported')?.data.source
  return { title, turns, imported, error, more, loading, earlier, retry: () => setAttempt(n => n + 1) }
}

export function ReplayPage() {
  const { sessionId } = useParams()
  return sessionId ? <Replay key={sessionId} sessionId={sessionId}/> : null
}

function Replay({ sessionId }: { sessionId: string }) {
  const navigate = useNavigate()
  const { title, turns, imported, error, more, loading, earlier, retry } = useTrace(sessionId)
  const [selected, setSelected] = useState<number>()
  const [filter, setFilter] = useState<Filter>('all')
  const [search, setSearch] = useState('')
  const query = useDeferredValue(search.trim().toLowerCase())
  const [collapsed, setCollapsed] = useState<ReadonlySet<number>>(new Set())
  const [seek, setSeek] = useState<{ seq: number }>()
  const list = useRef<HTMLDivElement>(null)
  const [viewport, setViewport] = useState({ top: 0, height: 720 })
  const input = useRef<HTMLInputElement>(null)
  const { lines, visible, counts } = useMemo(() => {
    const lines: Line[] = []
    const visible = new Set<number>()
    const counts: Record<Filter, number> = { input: 0, tool: 0, model: 0, issues: 0, all: 0 }
    for (const turn of turns) {
      const rows = turn.rows.filter(row => {
        counts.all++
        counts[row.kind]++
        if (row.failed) counts.issues++
        if (!matches(row, filter, query)) return false
        visible.add(row.seq)
        return true
      })
      const failure = turn.end?.data.reason === 'error' && !turn.rows.some(r => r.failed)
      if (failure) counts.issues++
      const showFailure = failure && (filter === 'all' || filter === 'issues') && (!query || turn.end?.data.errorCode?.toLowerCase().includes(query))
      if (!rows.length && !showFailure && (filter !== 'all' || query)) continue
      lines.push({ turn })
      if (!collapsed.has(turn.seq)) for (const row of rows) lines.push({ turn, row })
    }
    return { lines, visible, counts }
  }, [turns, filter, query, collapsed])
  const position = selected === undefined ? -1 : lines.findIndex(line => line.row?.seq === selected)
  const current = lines[position]
  const neighbor = (direction: number) => {
    for (let i = position + direction; i >= 0 && i < lines.length; i += direction) {
      const row = lines[i]?.row
      if (row) return () => { setSelected(row.seq); setSeek({ seq: row.seq }) }
    }
    return undefined
  }
  const close = () => setSelected(undefined)
  const reset = () => {
    setFilter('all')
    setSearch('')
    setCollapsed(new Set())
    close()
  }
  const jump = useCallback((seq: number) => {
    setSelected(seq)
    setSeek({ seq })
    setCollapsed(new Set())
    setFilter('all')
    setSearch('')
  }, [])
  useLayoutEffect(() => {
    const el = list.current!
    const observer = new ResizeObserver(() => setViewport({ top: el.scrollTop, height: el.clientHeight }))
    observer.observe(el)
    return () => observer.disconnect()
  }, [])
  const first = turns[0]?.seq
  useLayoutEffect(() => {
    const el = list.current!
    el.scrollTop = 0
    setViewport({ top: 0, height: el.clientHeight })
  }, [first, filter, query])
  useLayoutEffect(() => {
    if (!seek) return
    const index = lines.findIndex(line => line.row?.seq === seek.seq)
    if (index < 0) return
    const el = list.current!
    el.scrollTop = (index + .5) * lineHeight - el.clientHeight / 2
    setViewport({ top: el.scrollTop, height: el.clientHeight })
    setSeek(undefined)
  }, [seek, lines])
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') {
        e.preventDefault()
        input.current?.focus()
        input.current?.select()
      }
      if (e.key === 'Escape' && !e.defaultPrevented) {
        if (selected !== undefined) close()
        else if (search) setSearch('')
        else navigate('/sessions/' + sessionId)
      }
    }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  }, [selected, sessionId, search, navigate])

  let from = Math.max(0, Math.floor(viewport.top / lineHeight) - 8)
  const to = Math.ceil((viewport.top + viewport.height) / lineHeight) + 8
  const windowed = lines.slice(from, to)
  // Keep the heading mounted even when earlier steps of a long turn scroll out.
  if (windowed[0]?.row && from > 0) {
    windowed.unshift({ turn: windowed[0].turn })
    from--
  }
  const groups: { turn: TraceTurn; rows: TraceRow[] }[] = []
  for (const { turn, row } of windowed) {
    if (!row) groups.push({ turn, rows: [] })
    else groups.at(-1)?.rows.push(row)
  }
  const hasPanel = current?.row !== undefined
  return (
    <div className="replay">
      <header className="trace-head">
        <button className="trace-link" aria-label={t('返回会话')} onClick={() => navigate('/sessions/' + sessionId)}>
          <Glyph name="arrowLeft"/><span>{t('返回会话')}</span>
        </button>
        <h2>{t('执行轨迹')}</h2>
        <span className="trace-title" title={title}>{title}</span>
        {turns.length > 0 && <button className="trace-link trace-fold" onClick={() => {
          setCollapsed(collapsed.size ? new Set() : new Set(turns.map(turn => turn.seq)))
          close()
        }}>
          <Glyph name="layers" size={15}/>{collapsed.size ? t('展开全部') : t('折叠全部')}
        </button>}
      </header>
      {imported && <div className="trace-note" title={imported.file}>{t('导入自 {file} · {bytes} 字节 · SHA-256 {hash} · {time}', {
        file: imported.file, bytes: imported.bytes, hash: imported.sha256.slice(0, 12), time: new Date(imported.importedAt).toLocaleString(),
      })}</div>}
      {turns.length > 0 && <>
        <TraceOverview turns={turns} selected={selected} visible={visible} onSeek={jump}/>
        <div className="trace-toolbar">
          <div className="trace-filters">
            {(['all', ...lanes, 'issues'] as const).map(kind => <button key={kind} data-kind={kind} aria-pressed={filter === kind}
              onClick={() => { setFilter(kind); setCollapsed(new Set()); close() }}>
              {kind === 'all' ? t('全部') : kind === 'issues' ? t('异常') : laneName(kind)}
              <small>{counts[kind]}</small>
            </button>)}
          </div>
          <label className="trace-search">
            <Glyph name="search" size={15}/>
            <input ref={input} value={search} aria-label={t('搜索已加载记录')} placeholder={t('搜索已加载记录')}
              onChange={e => { setSearch(e.target.value); setCollapsed(new Set()); close() }}/>
            {search ? <button aria-label={t('清空搜索')} onClick={() => setSearch('')}><Glyph name="close" size={14}/></button> : <kbd>Ctrl F</kbd>}
          </label>
        </div>
      </>}
      {more && <button className="trace-earlier" disabled={loading} onClick={() => void earlier()}>
        {loading ? t('加载中…') : t('加载更早的轮次')}
      </button>}
      {error && <div role="alert" className="trace-note">{error} {!more && <button className="trace-link" onClick={retry}>{t('重试')}</button>}</div>}
      <div className="trace-body">
        <div ref={list} className="trace-list" onScroll={e => setViewport({ top: e.currentTarget.scrollTop, height: e.currentTarget.clientHeight })}>
          {lines.length === 0 && !error && <div className="trace-empty">
            <Glyph name="pulse" size={28}/>
            {loading ? t('加载中…') : turns.length ? t('没有匹配的记录') : t('当前会话暂无执行记录')}
            {turns.length > 0 && <button className="trace-link" onClick={reset}>{t('清除筛选')}</button>}
          </div>}
          <div style={{ height: lines.length * lineHeight, paddingTop: from * lineHeight }}>
            {groups.map(({ turn, rows }) => {
              const reason = turn.end?.data.reason
              const folded = collapsed.has(turn.seq)
              const prompt = folded ? turn.rows.find(r => r.kind === 'input')?.text : undefined
              return <section key={turn.seq}>
                <div className="trace-round">
                  <button aria-expanded={!folded} onClick={() => {
                    const next = new Set(collapsed)
                    if (folded) next.delete(turn.seq)
                    else next.add(turn.seq)
                    if (current?.turn === turn) close()
                    setCollapsed(next)
                  }}>
                    <Glyph name="chevron" size={14}/><b>{t('第 {n} 轮', { n: turn.turn })}</b>
                    <span className="trace-status" data-reason={turn.rewound ? 'rewound' : reason}>{turn.rewound ? t('已撤回') : turnStatus(reason)}</span>
                    <span className="trace-round-info">{turn.end?.data.errorCode || t('{n} 步', { n: turn.steps })}</span>
                    {prompt && <span className="trace-round-prompt">{compact(prompt)}</span>}
                    <span className="trace-round-time" title={new Date(turn.start).toLocaleString()}>{timeOf(turn.start)}</span>
                    <span className="trace-duration">{elapsed(turn.start, turn.end?.time)}</span>
                  </button>
                </div>
                {rows.map(row => {
                  const preview = rowPreview(row)
                  return <button key={row.seq} data-kind={row.kind} data-seq={row.seq} aria-pressed={selected === row.seq}
                    className={'trace-row' + (row.kind === 'tool' ? ' replay-item' : '') + (row.failed ? ' failed' : '')}
                    onClick={() => setSelected(selected === row.seq ? undefined : row.seq)}>
                    <span className="trace-step" title={new Date(row.start).toLocaleString()}>{row.kind === 'input'
                      ? <Glyph name="user" size={14}/> : t('第 {n} 步', { n: row.kind === 'tool' ? row.call.data.step : row.step })}</span>
                    <i className="trace-dot"/>
                    <span className="trace-tag">{laneName(row.kind)}</span>
                    {row.kind === 'tool' && <b title={row.call.data.name}>{row.call.data.name}</b>}
                    <span className="trace-summary">
                      {preview && <span>{preview}</span>}
                      {row.kind === 'tool' && row.output && <span className="trace-output">{preview && <i>→</i>}{outputPreview(row)}</span>}
                    </span>
                    {row.failed && <span className="trace-failed">{t('异常')}</span>}
                    {row.kind !== 'input' && <span className="trace-duration">{elapsed(row.start, row.end)}</span>}
                    <Glyph name="chevron" size={13}/>
                  </button>
                })}
              </section>
            })}
          </div>
        </div>
        {hasPanel && <button className="trace-shade" aria-label={t('关闭详情')} onClick={close}/>}
        {current?.row && <TraceDetails key={current.row.seq} sessionId={sessionId} turn={current.turn} row={current.row}
          previous={neighbor(-1)} next={neighbor(1)} close={close}/>}
      </div>
    </div>
  )
}
