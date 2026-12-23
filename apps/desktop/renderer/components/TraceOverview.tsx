import { memo, useMemo, useState } from 'react'
import { t, useLocale } from '../i18n/index.ts'
import { compact, elapsed, lanes, layoutTrace, type Lane, type Scale, type TraceTurn, type TraceRow } from '../store/replayTimeline.ts'
import { Glyph } from './WorkspaceArt.tsx'

export function laneName(kind: Lane) {
  return kind === 'input' ? t('输入') : kind === 'model' ? t('模型') : t('工具')
}

export function rowTitle(row: TraceRow) {
  if (row.kind === 'tool') return row.call.data.name
  if (row.kind === 'input') return t('用户输入')
  return row.request?.data.header.model || row.answer?.data.message.model || t('模型请求')
}

export function rowPreview(row: TraceRow) {
  const text = compact(row.text)
  if (text || row.kind !== 'model') return text
  if (row.failed) return t('请求未完成')
  if (!row.request) return t('该步骤没有记录模型请求')
  return row.end === undefined ? t('等待模型响应…') : t('未记录回复正文')
}

interface Props {
  turns: readonly TraceTurn[]
  selected: number | undefined
  visible: ReadonlySet<number>
  onSeek: (seq: number) => void
}

export const TraceOverview = memo(function TraceOverview({ turns, selected, visible, onSeek }: Props) {
  const locale = useLocale()
  const [scale, setScale] = useState<Scale>('turn')
  const [hover, setHover] = useState<number>()
  const { bars, start, end } = useMemo(() => layoutTrace(turns, scale), [turns, scale])
  const active = bars.find(bar => bar.row.seq === (hover ?? selected))
  const ticks = scale === 'time' ? 4 : Math.min(turns.length, 6)
  const guides = Array.from({ length: ticks }, (_, i) => {
    const index = Math.floor(i * turns.length / ticks)
    return scale === 'time'
      ? { left: i / ticks, label: i ? elapsed(0, (end - start) * i / ticks) : '0 s' }
      : { left: index / turns.length, label: t('第 {n} 轮', { n: turns[index]!.turn }) }
  })
  const marks = useMemo(() => bars.map(({ row, turn, left, width }) => (
    <button key={row.seq} type="button" tabIndex={-1} data-kind={row.kind} data-seq={row.seq}
      className={'trace-mark' + (visible.has(row.seq) ? '' : ' muted') + (row.failed ? ' failed' : '')}
      style={{ left: (left * 100) + '%', width: (width * 100) + '%' }}
      title={[t('第 {n} 轮', { n: turn.turn }), row.kind === 'input' ? '' : t('第 {n} 步', { n: row.kind === 'tool' ? row.call.data.step : row.step }), rowTitle(row), rowPreview(row).slice(0, 90), row.end === undefined ? '' : elapsed(row.start, row.end)].filter(Boolean).join(' · ')}
      onMouseEnter={() => setHover(row.seq)} onMouseLeave={() => setHover(undefined)}
      onClick={() => onSeek(row.seq)} />
  )), [bars, visible, onSeek, locale])
  return (
    <section className="trace-overview" aria-label={t('时间轴概览')}>
      <div className="trace-stats">
        <div className="trace-scale">
          <button aria-pressed={scale === 'turn'} onClick={() => setScale('turn')}><Glyph name="layers" size={14}/>{t('轮次')}</button>
          <button aria-pressed={scale === 'time'} onClick={() => setScale('time')}><Glyph name="clock" size={14}/>{t('时长')}</button>
        </div>
        <div className="trace-totals">
          <span>{t('共 {n} 轮', { n: turns.length })}</span>
          <span>{t('{n} 次模型请求', { n: bars.filter(b => b.row.kind === 'model' && b.row.request).length })}</span>
          <span>{t('{n} 次工具调用', { n: bars.filter(b => b.row.kind === 'tool').length })}</span>
        </div>
      </div>
      <div className="trace-chart">
        <div className="trace-legend">{lanes.map(kind => <span data-kind={kind} key={kind}><i/>{laneName(kind)}</span>)}</div>
        <div className="trace-plot">
          {guides.map(({ left, label }) => <span key={left} className="trace-guide" style={{ left: (left * 100) + '%' }}><span>{label}</span></span>)}
          {scale === 'time' && <span className="trace-guide last"><span>{elapsed(start, end)}</span></span>}
          {marks}
          {active && <div className="trace-cursor" style={{ left: (active.left * 100) + '%', width: (active.width * 100) + '%' }}>
            <i data-kind={active.row.kind}/>
          </div>}
        </div>
      </div>
    </section>
  )
})
