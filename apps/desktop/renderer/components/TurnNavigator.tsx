import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { t } from '../i18n/index.ts'

const MARK_PITCH_PX = 10
const RAIL_INSET_PX = 6
const RAIL_MAX_HEIGHT_PX = 420
const PREVIEW_HEIGHT_PX = 96

export interface TurnAnchor {
  readonly key: number
  readonly turn: number
  readonly text: string
}

export function TurnNavigator({
  anchors,
  viewportRef,
  onJump,
}: {
  readonly anchors: readonly TurnAnchor[]
  readonly viewportRef: { readonly current: HTMLDivElement | null }
  readonly onJump: (key: number) => void
}) {
  // 仅定位条订阅滚动变化，跨轮高亮无需重绘整页 Markdown。
  const [activeKey, setActiveKey] = useState<number | null>(null)
  useEffect(() => {
    const viewport = viewportRef.current
    const host = viewport?.querySelector<HTMLElement>('.sessionstream')
    if (!host || !viewport || anchors.length < 2) return
    const nodes = Array.from(host.querySelectorAll<HTMLElement>('[data-turn-key]'))
    if (!nodes.length) return
    let frame = 0
    const compute = () => {
      frame = 0
      if (!viewport.clientHeight) return
      const bottom = viewport.scrollHeight - viewport.clientHeight
      const line = viewport.getBoundingClientRect().top + viewport.clientHeight / 3
      // 在底部始终指向最后一轮，即使最后一条回复只有一行。
      let lo = bottom > 1 && viewport.scrollTop >= bottom - 2 ? nodes.length - 1 : 0
      let hi = viewport.scrollTop <= 1 ? 0 : nodes.length - 1
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2)
        if (nodes[mid]!.getBoundingClientRect().top <= line) lo = mid
        else hi = mid - 1
      }
      setActiveKey(Number(nodes[lo]!.dataset.turnKey))
    }
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(compute)
    }
    const observer = new ResizeObserver(schedule)
    observer.observe(viewport)
    observer.observe(host)
    viewport.addEventListener('scroll', schedule, { passive: true })
    schedule()
    return () => {
      observer.disconnect()
      viewport.removeEventListener('scroll', schedule)
      cancelAnimationFrame(frame)
    }
  }, [anchors, viewportRef])

  const [hovered, setHovered] = useState<number | null>(null)
  const [scrollTop, setScrollTop] = useState(0)
  const scrollerRef = useRef<HTMLDivElement>(null)
  const [height, setHeight] = useState(RAIL_MAX_HEIGHT_PX)
  const visible = anchors.length >= 2
  const totalHeight = anchors.length * MARK_PITCH_PX + RAIL_INSET_PX * 2
  const activeIndex = anchors.findIndex((item) => item.key === activeKey)

  // 输入框增高、分栏和窗口缩放都会改变实际可用高度。
  useLayoutEffect(() => {
    const scroller = scrollerRef.current
    if (!scroller) return
    const resize = new ResizeObserver(() => setHeight(scroller.clientHeight))
    resize.observe(scroller)
    return () => resize.disconnect()
  }, [visible])

  useLayoutEffect(() => {
    const scroller = scrollerRef.current
    if (!scroller || activeIndex < 0 || !height) return
    const top = RAIL_INSET_PX + activeIndex * MARK_PITCH_PX
    if (top < scroller.scrollTop + MARK_PITCH_PX) {
      scroller.scrollTop = top - MARK_PITCH_PX * 2
    } else if (top > scroller.scrollTop + height - MARK_PITCH_PX * 2) {
      scroller.scrollTop = top - height + MARK_PITCH_PX * 2
    }
    setScrollTop(scroller.scrollTop)
  }, [activeIndex, height, visible])

  if (!visible) return null
  const index = anchors.findIndex((item) => item.key === hovered)
  const previewItem = anchors[index]
  const center = RAIL_INSET_PX + (index + 0.5) * MARK_PITCH_PX - scrollTop
  const previewTop = Math.min(Math.max(0, center - PREVIEW_HEIGHT_PX / 2), Math.max(0, height - PREVIEW_HEIGHT_PX))
  return (
    <div
      className="turnnav"
      style={{ height: Math.min(totalHeight, RAIL_MAX_HEIGHT_PX) }}
      onMouseLeave={() => setHovered(null)}
      onKeyDown={(event) => {
        if (event.key === 'Escape') setHovered(null)
      }}
    >
      {previewItem && (
        <div className="turnnav-preview" style={{ top: previewTop }} role="tooltip">
          <span className="turnnav-preview-idx">{t('第 {n} 轮', { n: previewItem.turn })}</span>
          <span className="turnnav-preview-text">{previewItem.text.slice(0, 160)}</span>
        </div>
      )}
      <div
        className="turnnav-scroller"
        ref={scrollerRef}
        onScroll={(event) => setScrollTop(event.currentTarget.scrollTop)}
      >
        <div className="turnnav-marks" style={{ height: totalHeight }}>
          {anchors.map((anchor, index) => (
            <button
              key={anchor.key}
              type="button"
              className={
                'turnnav-mark' + (index === activeIndex ? ' active' : '') + (anchor.key === hovered ? ' hovered' : '')
              }
              style={{ top: RAIL_INSET_PX + index * MARK_PITCH_PX }}
              aria-label={t('跳到第 {n} 轮', { n: anchor.turn })}
              aria-current={index === activeIndex ? 'true' : undefined}
              onMouseEnter={() => setHovered(anchor.key)}
              onFocus={() => setHovered(anchor.key)}
              onBlur={() => setHovered(null)}
              onClick={() => {
                onJump(anchor.key)
                setHovered(null)
              }}
            />
          ))}
        </div>
      </div>
      {scrollTop > 2 && <div className="turnnav-fade top" />}
      {scrollTop + height < totalHeight - 2 && <div className="turnnav-fade bottom" />}
    </div>
  )
}
