import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { viewerRule, type PreviewBounds, type PreviewStatus } from '../../electron/preview-contract.ts'
import { OpenFileContext, previewBlocked, type PreviewDesk, type PreviewTab } from '../store/previewDesk.ts'
import { normalizePath } from '@lcode/util'
import { shortPath } from '../store/outputs.ts'
import { t } from '../i18n/index.ts'
import { Glyph } from './WorkspaceArt.tsx'
import { Markdown } from './Markdown.tsx'
import { toast } from './toast.ts'
import '../styles/output-preview.css'

const basename = (path: string) => path.split(/[\\/]/).pop() || path

function HtmlPage({ tab, desk }: { tab: PreviewTab; desk: PreviewDesk }) {
  const slot = useRef<HTMLDivElement>(null)
  const [status, setStatus] = useState<PreviewStatus['state'] | 'loading'>('loading')
  const version = tab.doc!.version
  const patch = useRef(desk.patch)
  patch.current = desk.patch
  useLayoutEffect(() => {
    const node = slot.current!
    const bridge = window.lcode.preview
    const id = crypto.randomUUID()
    const scroller = node.closest('.stream')
    let previous = ''
    let raf = 0
    let active = true
    const unsubscribe = bridge.onStatus((msg) => {
      if (!active || msg.id !== id) return
      if (msg.state === 'input') {
        patch.current(tab.key, { dirty: true })
        return
      }
      setStatus((prev) => (msg.state === 'ready' && prev !== 'loading' ? prev : msg.state))
    })
    setStatus('loading')
    void bridge.mount({ id, file: tab.file, version }).catch(() => {
      if (active) setStatus('failed')
    })
    // ResizeObserver alone misses the movement of a live message above the preview.
    function layout() {
      const r = node.getBoundingClientRect()
      const container = scroller?.getBoundingClientRect()
      const top = Math.max(container?.top ?? 0, r.top)
      const bottom = Math.min(container?.bottom ?? innerHeight, r.bottom)
      const box: PreviewBounds | null =
        document.hidden || bottom <= top || previewBlocked()
          ? null
          : { x: r.left, y: r.top, width: r.width, height: r.height, top, bottom }
      const signature = JSON.stringify(box)
      if (signature !== previous) {
        previous = signature
        void bridge.bounds(id, box)
      }
      raf = requestAnimationFrame(layout)
    }
    layout()
    return () => {
      active = false
      cancelAnimationFrame(raf)
      unsubscribe()
      void bridge.close(id)
    }
  }, [tab.key, version, tab.file])
  const warning =
    status === 'failed'
      ? t('预览已停止，请刷新或查看源码')
      : status === 'changed'
        ? t('文件已变化，请刷新')
        : status === 'blocked'
          ? t('已拦截外部资源，效果可能不完整')
          : status === 'error'
            ? t('页面脚本出错，请检查源码')
            : ''
  return (
    <>
      {warning && (
        <div role="status" className="op-warning">
          {warning}
        </div>
      )}
      <div ref={slot} className="op-live">
        {status === 'loading' && t('正在打开页面')}
      </div>
    </>
  )
}

function Source({ content }: { content: string }) {
  const [query, setQuery] = useState('')
  const [at, setAt] = useState(0)
  const code = useRef<HTMLPreElement>(null)
  const pieces = query ? content.split(query, 1002) : [content]
  const count = pieces.length - 1
  useEffect(() => {
    const el = code.current?.querySelector('mark.on')
    if (el && code.current) code.current.scrollTop = Math.max(0, (el as HTMLElement).offsetTop - 40)
  }, [at, query])
  return (
    <>
      <div className="op-search">
        <Glyph name="search" size={14} />
        <input
          aria-label={t('查找')}
          placeholder={t('查找')}
          value={query}
          onChange={(e) => {
            setQuery(e.target.value)
            setAt(0)
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && count) setAt((at + (e.shiftKey ? count - 1 : 1)) % count)
          }}
        />
        {query && (
          <span>
            {count ? at + 1 : 0} / {count > 1000 ? '1000+' : count}
          </span>
        )}
        <button
          title={t('复制')}
          onClick={() =>
            void navigator.clipboard.writeText(content).then(
              () => toast(t('已复制')),
              () => toast(t('复制失败')),
            )
          }
        >
          <Glyph name="copy" size={14} />
        </button>
      </div>
      <pre className="op-code mono" ref={code}>
        <span aria-hidden className="op-lines">
          {content
            .split('\n')
            .map((_, i) => i + 1)
            .join('\n')}
        </span>
        <code>
          {pieces.map((part, i) => (
            <span key={i}>
              {i > 0 && <mark className={i - 1 === at ? 'on' : ''}>{query}</mark>}
              {part}
            </span>
          ))}
          {count === 1001 ? content.slice(pieces.join(query).length) : ''}
        </code>
      </pre>
    </>
  )
}

export function OutputPreview({ desk, tab, inline = false }: { desk: PreviewDesk; tab: PreviewTab; inline?: boolean }) {
  const { doc, file, error, loading } = tab
  const name = basename(file.path)
  const rule = doc ? viewerRule(doc.path) : undefined
  const dual = doc?.viewer !== 'text' && rule?.capabilities.includes('source')
  const source = doc?.viewer === 'text' || tab.source || (doc?.viewer === 'html' && !doc.canRun)
  const image = rule?.capabilities.includes('zoom') && !source
  const zoom = typeof tab.scale === 'number' ? tab.scale : 1
  const sourceOnly = doc?.viewer === 'html' && !doc.canRun
  const container = useRef<HTMLElement>(null)
  const positionKey = (source ? 'source:' : 'view:') + tab.key
  const positions = desk.positions
  useLayoutEffect(() => {
    const element = container.current?.querySelector<HTMLElement>('.op-code,.op-markdown,.op-image')
    if (!element) return
    const saved = positions.get(positionKey)
    if (saved) element.scrollTo(saved)
    const remember = () => positions.set(positionKey, { left: element.scrollLeft, top: element.scrollTop })
    element.addEventListener('scroll', remember, { passive: true })
    return () => element.removeEventListener('scroll', remember)
  }, [positions, positionKey, doc?.version])
  return (
    <section
      ref={container}
      className={'op-document' + (inline ? ' op-inline' : '')}
      aria-label={t('文件预览')}
      data-file={name}
    >
      <div className="op-tools">
        <span className="op-path" title={file.path}>
          <Glyph name={image ? 'layers' : 'build'} size={15} />
          <b dir="auto">{inline ? name : shortPath(file.path)}</b>
        </span>
        {dual && !sourceOnly && (
          <div className="op-switch">
            <button aria-pressed={!source} onClick={() => desk.patch(tab.key, { source: false })}>
              {t('预览')}
            </button>
            <button aria-pressed={!!source} onClick={() => desk.patch(tab.key, { source: true })}>
              {t('源码')}
            </button>
          </div>
        )}
        {image && (
          <>
            <button aria-label={t('缩小')} onClick={() => desk.patch(tab.key, { scale: Math.max(0.25, zoom - 0.25) })}>
              −
            </button>
            <button
              title={zoom === 1 && tab.scale !== 'original' ? t('原始尺寸') : t('适应窗口')}
              onClick={() => desk.patch(tab.key, { scale: tab.scale === 'original' || zoom !== 1 ? 1 : 'original' })}
            >
              {tab.scale === 'original' ? '1:1' : Math.round(zoom * 100) + '%'}
            </button>
            <button aria-label={t('放大')} onClick={() => desk.patch(tab.key, { scale: Math.min(5, zoom + 0.25) })}>
              +
            </button>
          </>
        )}
        <button title={t('刷新')} disabled={loading} onClick={() => void desk.refresh(tab)}>
          <Glyph name="refresh" size={14} />
        </button>
        {inline && (
          <>
            <button className="op-expand" onClick={() => desk.open(file.path)} title={t('在侧栏打开')}>
              <Glyph name="expand" size={14} />
              {t('展开')}
            </button>
            <button aria-label={t('关闭预览')} onClick={() => desk.close(tab)}>
              <Glyph name="close" size={14} />
            </button>
          </>
        )}
      </div>
      {sourceOnly && <div className="op-warning">{t('未信任工作区，仅显示源码')}</div>}
      {tab.stale && <div className="op-warning">{t('文件已变化，请刷新')}</div>}
      {doc?.truncated && <div className="op-warning">{t('文件过大，只显示前 {n} KB', { n: 256 })}</div>}
      {error && doc && (
        <div className="op-warning" role="status">
          {error}
        </div>
      )}
      {!doc ? (
        <div className="op-placeholder" role="status">
          {error || t('正在读取文件…')}
        </div>
      ) : source ? (
        <Source content={doc.content} />
      ) : image ? (
        <div className="op-image">
          <img
            alt={name}
            draggable={false}
            onError={() => desk.patch(tab.key, { error: t('无法显示图片，请检查文件格式') })}
            src={
              doc.viewer === 'svg' ? 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(doc.content) : doc.content
            }
            style={
              tab.scale === 'original'
                ? { width: 'auto', height: 'auto' }
                : { width: zoom * 100 + '%', height: zoom * 100 + '%' }
            }
          />
        </div>
      ) : doc.viewer === 'markdown' ? (
        <div className="op-markdown">
          <OpenFileContext.Provider
            value={(path) => {
              const target = normalizePath(path)
              const directory = doc.path.slice(0, doc.path.lastIndexOf('/') + 1)
              desk.open(/^(?:[a-z]:\/|\/)/i.test(target) ? target : normalizePath(directory + target))
            }}
          >
            <Markdown text={doc.content} />
          </OpenFileContext.Provider>
        </div>
      ) : (
        <HtmlPage desk={desk} tab={tab} />
      )}
      <div className="op-bottom">
        <span>{doc && !error ? (doc.size / 1024).toFixed(1) + ' KB · ' + t('当前磁盘版本') : ''}</span>
        <button onClick={() => desk.followup(file.path)}>
          <Glyph name="edit" size={14} />
          {t('继续修改')}
        </button>
      </div>
    </section>
  )
}

export function FileTabs({
  desk,
  focus,
  toggleFocus,
  tools,
}: {
  desk: PreviewDesk
  focus: boolean
  toggleFocus: () => void
  tools: () => void
}) {
  const active = useRef<HTMLButtonElement>(null)
  useLayoutEffect(() => {
    active.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [desk.selected?.key])
  return (
    <>
      <div className="op-tabs">
        <button title={t('变更、文件与任务')} onClick={tools}>
          <Glyph name="layers" size={16} />
        </button>
        <div
          className="op-track"
          onWheel={(e) => {
            e.currentTarget.scrollLeft += e.deltaY
          }}
        >
          {desk.tabs.map((tab) => {
            const path = tab.file.path
            const selected = desk.selected?.key === tab.key
            const same = desk.tabs.some((x) => x.key !== tab.key && basename(x.file.path) === basename(path))
            return (
              <div
                key={tab.key}
                className={'op-tab' + (selected ? ' on' : '')}
                onAuxClick={(e) => {
                  if (e.button === 1) desk.close(tab)
                }}
              >
                <button
                  className="op-name"
                  title={path}
                  aria-pressed={selected}
                  ref={selected ? active : undefined}
                  onClick={() => desk.select(tab.key)}
                >
                  <Glyph name="review" size={14} />
                  <span>{same ? shortPath(path) : basename(path)}</span>
                </button>
                <button aria-label={t('关闭') + ' ' + basename(path)} onClick={() => desk.close(tab)}>
                  <Glyph name="close" size={12} />
                </button>
              </div>
            )
          })}
        </div>
        <button className="op-add" title={t('打开文件')} aria-label={t('打开文件')} onClick={() => void desk.pick()}>
          <Glyph name="plus" />
        </button>
        <button className="op-focus" title={t('专注预览')} aria-pressed={focus} onClick={toggleFocus}>
          <Glyph name={focus ? 'arrowLeft' : 'expand'} size={15} />
        </button>
      </div>
      {desk.selected && <OutputPreview key={desk.selected.key} desk={desk} tab={desk.selected} />}
    </>
  )
}
