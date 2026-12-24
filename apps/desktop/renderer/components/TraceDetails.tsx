import { useEffect, useState } from 'react'
import { uiProofsOf, type UiEntry, type ModelMessage } from '@lcode/session'
import { t } from '../i18n/index.ts'
import { compact, contentText, elapsed, uiOp, type ModelRow, type ToolRow, type TraceRow, type TraceTurn } from '../store/replayTimeline.ts'
import { attachmentBridge, sessionBridge, type HistorySnapshot } from '../store/sessionBridge.ts'
import { ToolCard } from './ToolCard.tsx'
import { Glyph } from './WorkspaceArt.tsx'
import { Markdown } from './Markdown.tsx'
import { laneName, rowPreview, rowTitle } from './TraceOverview.tsx'

function Screenshot({ image }: { image: NonNullable<UiEntry['image']> }) {
  const [data, setData] = useState<string>()
  useEffect(() => {
    let active = true
    const attachments = attachmentBridge()
    if (!attachments) setData('')
    else void attachments.read({ hash: image.hash, media_type: image.mediaType })
      .then(value => { if (active) setData(value.data) }, () => { if (active) setData('') })
    return () => { active = false }
  }, [image.hash, image.mediaType])
  return data ? <img alt={t('界面截图')} src={'data:image/png;base64,' + data}/> :
    <span>{data === '' ? t('截图不可用') : t('加载中…')}</span>
}

function ScreenEvidence({ row }: { row: ToolRow }) {
  const [proof] = uiProofsOf(row.result?.data.meta)
  if (!proof || !['ui_test','plugin_call'].includes(row.call.data.name)) return null
  return <section className="trace-ui-proof">
    <h4>{t('界面验证')}<strong data-status={proof.status}>{t(proof.status === 'passed' ? '已验证' : proof.status === 'failed' ? '未通过' : '待验证')}</strong></h4>
    <code>{proof.target}{proof.mobile && ' · ' + t('窄屏')}</code>
    <ol>{proof.entries.map(e => <li key={e.step}>
      <div><span className={e.ok ? '' : 'trace-failed'}>{e.step}</span><b>{t(uiOp[e.op] ?? e.op)}</b>{e.target}<small>{e.elapsed} ms</small></div>
      {e.image && <Screenshot key={e.image.hash} image={e.image}/>}
    </li>)}</ol>
  </section>
}

function pretty(value: unknown) {
  return JSON.stringify(value, (_key, item) => item?.type === 'image' && item.mediaType ? { ...item, data: '[…]' } : item, 2)
}

function TextBlock({ title, text }: { title: string; text: string }) {
  const [copied, setCopied] = useState('')
  const [limit, setLimit] = useState(12000)
  return <section className="trace-block">
    <h4>{title}
      {text && <button className="trace-link" onClick={() => {
        void navigator.clipboard.writeText(text).then(() => setCopied(t('已复制')), () => setCopied(t('复制失败')))
      }}><Glyph name="copy" size={13}/>{copied || t('复制')}</button>}
    </h4>
    <pre>{text.slice(0, limit) || '—'}</pre>
    {text.length > limit && <button className="trace-link" onClick={() => setLimit(n => n + 12000)}>{t('展开更多')}</button>}
  </section>
}

function MessageDetails({ message, index }: { message: ModelMessage; index: number }) {
  const [open, setOpen] = useState(false)
  const role = 'toolCallId' in message ? t('工具') : message.role === 'user' ? t('输入') : t('模型')
  return <details onToggle={e => setOpen(e.currentTarget.open)}>
    <summary>#{index} · {role} · {compact(contentText(message.content)).slice(0, 55)}</summary>
    {open && <pre>{pretty(message)}</pre>}
  </details>
}

function RequestSnapshot({ sessionId, seq }: { sessionId: string; seq: number }) {
  const [snapshot, setSnapshot] = useState<HistorySnapshot>()
  const [error, setError] = useState('')
  const [limit, setLimit] = useState(20)
  const [raw, setRaw] = useState(false)
  useEffect(() => {
    let alive = true
    void sessionBridge()?.history({ session_id: sessionId, up_to_seq: seq })
      .then(value => { if (alive) setSnapshot(value) })
      .catch(err => { if (alive) setError(String(err)) })
    return () => { alive = false }
  }, [sessionId, seq])
  if (!snapshot) return <p>{error || t('加载中…')}</p>
  return <>
    <h4>{t('决策记录')}</h4>
    {snapshot.decisions.length === 0 ? <p>{t('该步骤没有权限决策记录')}</p> : <pre>{pretty(snapshot.decisions)}</pre>}
    <h4>{t('模型可见消息（{n} 条）', { n: snapshot.messages.length })}</h4>
    {snapshot.messages.length > limit && <button className="trace-link" onClick={() => setLimit(n => n + 20)}>{t('加载更早的消息')}</button>}
    {snapshot.messages.slice(-limit).map((message, i) => {
      const index = Math.max(0, snapshot.messages.length - limit) + i + 1
      return <MessageDetails key={index} message={message} index={index}/>
    })}
    <details onToggle={e => setRaw(e.currentTarget.open)}>
      <summary>{t('原始请求头')}</summary>
      {raw && <pre>{pretty(snapshot.header)}</pre>}
    </details>
  </>
}

function ToolOverview({ row, sessionId }: { row: ToolRow; sessionId: string }) {
  const { call, result } = row
  const meta = result?.data.meta
  const [hunks, setHunks] = useState<unknown[]>()
  const [error, setError] = useState('')
  useEffect(() => {
    if (!result || !meta || typeof meta !== 'object' || Array.isArray(meta) || meta.card !== 'diff' || meta.hunks) return
    let alive = true
    void sessionBridge()?.diff?.({ session_id: sessionId, seq: result.seq }).then(data => {
      const items = (data as { hunks?: unknown } | null)?.hunks
      if (alive && Array.isArray(items)) setHunks(items)
    }).catch(err => { if (alive) setError(String(err)) })
    return () => { alive = false }
  }, [sessionId, result, meta])
  const full = hunks && result && typeof meta === 'object' ? { ...result.data, meta: { ...meta, hunks } } : result?.data
  return <>
    <div className="replay-cards">
      <ToolCard sessionId={sessionId} call={{ ...call.data, seq: call.seq }} result={full} resultSeq={result?.seq}/>
    </div>
    {error && <p role="alert">{error}</p>}
    <TextBlock title={t('参数')} text={row.text || call.data.arguments}/>
    <TextBlock title={t('结果')} text={row.output || result?.data.error?.code || ''}/>
    {row.approvals.length > 0 && <TextBlock title={t('审批记录')} text={pretty(row.approvals.map(e => e.data))}/>}
  </>
}

function ModelOverview({ row }: { row: ModelRow }) {
  const usage = row.answer?.data.usage
  return <>
    <h4>{t('模型回复')}</h4>
    <Markdown text={row.text || rowPreview(row)}/>
    {usage && <dl>
      <dt>{t('输入')}</dt><dd>{usage.input.toLocaleString()} tokens</dd>
      <dt>{t('输出')}</dt><dd>{usage.output.toLocaleString()} tokens</dd>
      {usage.cacheRead !== undefined && <><dt>{t('缓存命中')}</dt><dd>{usage.cacheRead.toLocaleString()} tokens</dd></>}
    </dl>}
    {row.retries.length > 0 && <TextBlock title={t('重试记录')} text={pretty(row.retries.map(e => e.data))}/>}
  </>
}

interface Props {
  sessionId: string
  turn: TraceTurn
  row: TraceRow
  previous: (() => void) | undefined
  next: (() => void) | undefined
  close: () => void
}

export function TraceDetails({ sessionId, turn, row, previous, next, close }: Props) {
  const [tab, setTab] = useState('main')
  const model = row.kind === 'tool' ? row.model : row.kind === 'model' ? row : undefined
  const request = model?.request
  const schema = row.kind === 'tool' ? request?.data.header.tools?.find(tool => tool.name === row.call.data.name) : undefined
  const step = row.kind === 'tool' ? row.call.data.step : model?.step
  const tabs = [
    ['main', t('概览')],
    ...(row.kind === 'tool' ? [['args', t('参数')], ['result', t('结果')], ...(schema ? [['schema', 'Schema']] : [])] : []),
    ...(request ? [['context', t('上下文')]] : []),
  ] as [string, string][]
  return <aside className="trace-detail" data-kind={row.kind} aria-label={t('事件详情')}>
    <div className="trace-detail-head">
      <span className="trace-tag">{laneName(row.kind)}</span>
      <b>{t('第 {n} 轮', { n: turn.turn })}{step !== undefined && ' · ' + t('第 {n} 步', { n: step })}</b>
      <button className="trace-icon" disabled={!previous} onClick={previous} title={t('上一条记录')} aria-label={t('上一条记录')}><Glyph name="chevron"/></button>
      <button className="trace-icon" disabled={!next} onClick={next} title={t('下一条记录')} aria-label={t('下一条记录')}><Glyph name="chevron"/></button>
      <button className="trace-icon" onClick={close} aria-label={t('关闭详情')}><Glyph name="close"/></button>
    </div>
    {tabs.length > 1 && <div className="trace-tabs">{tabs.map(([id, label]) =>
      <button key={id} aria-pressed={tab === id} onClick={() => setTab(id)}>{label}</button>)}</div>}
    <div key={tab} className="trace-scroll">
      {tab === 'main' && <>
        <h3>{rowTitle(row)}</h3>
        <div className="trace-timing">
          <Glyph name="clock" size={14}/>{new Date(row.start).toLocaleString()}
          {row.end !== undefined && <span>{elapsed(row.start, row.end)}</span>}
          {row.failed && <span className="trace-failed">{t('异常')}</span>}
        </div>
        {row.kind === 'input' && <div className="trace-input">{row.text}</div>}
        {row.kind === 'model' && <ModelOverview row={row}/>}
        {row.kind === 'tool' && <><ScreenEvidence row={row}/><ToolOverview row={row} sessionId={sessionId}/></>}
      </>}
      {tab === 'args' && row.kind === 'tool' && <TextBlock title={t('原始参数')} text={row.call.data.arguments}/>}
      {tab === 'result' && row.kind === 'tool' && <>
        <TextBlock title={t('结果')} text={row.output}/>
        {row.result?.data.error && <TextBlock title={t('错误')} text={pretty(row.result.data.error)}/>}
      </>}
      {tab === 'schema' && schema && <>
        <p>{schema.description}</p><TextBlock title="Schema" text={pretty(schema.inputSchema)}/>
      </>}
      {tab === 'context' && request && <>
        <details><summary>{t('系统提示（当时的确切内容）')}</summary><pre>{request.data.header.system}</pre></details>
        {!!model?.sources.length && <details><summary>{t('上下文来源')}</summary><pre>{model.sources.join('\n')}</pre></details>}
        <RequestSnapshot sessionId={sessionId} seq={request.seq}/>
      </>}
    </div>
  </aside>
}
