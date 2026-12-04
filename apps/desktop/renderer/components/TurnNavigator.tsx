import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { t } from '../i18n/index.ts'

/**
 * 会话右侧的**轮次定位条**（对齐 DSH 的 TurnNavigator）。
 *
 * ## 解决什么问题
 *
 * 长会话滚动几千像素后，想回到"前面第 7 轮那句话"只能靠滚轮或搜索。这个竖条把
 * 每一轮用户提问压成一个刻度，点一下直接跳过去。
 *
 * ## 设计要点（与 DSH 对齐 / 刻意取舍）
 *
 * | 维度 | 做法 | 理由 |
 * |---|---|---|
 * | 刻度间距 | **固定 10px** | 刻度表示"有多少轮"，不该随轮次内容长短变形；太多时内部滚动而不是压缩 |
 * | 悬停预览 | 显示该轮的首句话 | 没有预览的定位条等于盲点，用户不知道点下去会去哪 |
 * | 当前位置指示 | 当前可见轮次高亮 | 滚轮滚动时指示要跟着走，否则用户失去位置感 |
 * | 层级 | 贴在内容区右侧、不遮挡正文 | 用 `position: sticky` 挂在滚动容器内，随内容区而非整个窗口 |
 *
 * ## 与 DSH 的差异
 *
 * DSH 用 `@tanstack/react-virtual` 做虚拟滚动（几千轮时只渲染可见刻度）。这里
 * 量级不同（本地会话通常几十到几百轮），直接用绝对定位就够，省掉一个依赖。
 * 如果将来轮次过万，再换成虚拟化。
 */

/** 每个刻度的高度（固定间距，与 DSH 一致）。 */
const MARK_PITCH_PX = 10
/** 定位条上下留白，避免首尾刻度贴着边缘。 */
const RAIL_INSET_PX = 6
/** 定位条可见高度的上限；超过后内部滚动。 */
const RAIL_MAX_HEIGHT_PX = 420
/** 预览浮层的估算高度，用于上下翻转判断。 */
const PREVIEW_HEIGHT_PX = 88

export interface TurnAnchor {
  /** 轮的稳定标识（用首条用户消息的 seq） */
  readonly key: number
  /** 该轮用户提问的纯文本，用于预览 */
  readonly text: string
}

export function TurnNavigator({
  anchors,
  activeKey,
  onJump,
}: {
  readonly anchors: readonly TurnAnchor[]
  readonly activeKey: number | null
  readonly onJump: (key: number) => void
}) {
  const [hovered, setHovered] = useState<number | null>(null)
  const [scrollTop, setScrollTop] = useState(0)
  const scrollerRef = useRef<HTMLDivElement>(null)
  const rootRef = useRef<HTMLDivElement>(null)

  /*
   * 刻度过多时内部滚动。`max-height` 用绝对像素而不是百分比：百分比相对滚动视口，
   * 窗口一高定位条就会被拉得过长，反而难对齐。
   */
  const totalHeight = anchors.length * MARK_PITCH_PX + RAIL_INSET_PX * 2
  const railHeight = Math.min(totalHeight, RAIL_MAX_HEIGHT_PX)
  const scrollable = totalHeight > RAIL_MAX_HEIGHT_PX

  const activeIndex = useMemo(
    () => (activeKey === null ? -1 : anchors.findIndex((item) => item.key === activeKey)),
    [anchors, activeKey],
  )

  /*
   * 当前轮不在可视范围内时，把刻度条自身滚过去——否则用户滚到第 200 轮时，
   * 右侧那条还在第 1-40 轮的位置，指示器根本看不见。
   */
  useEffect(() => {
    if (!scrollable || activeIndex < 0) return
    const scroller = scrollerRef.current
    if (scroller === null) return
    const markTop = RAIL_INSET_PX + activeIndex * MARK_PITCH_PX
    const viewTop = scroller.scrollTop
    const viewBottom = viewTop + railHeight
    if (markTop < viewTop + MARK_PITCH_PX) {
      scroller.scrollTop = Math.max(0, markTop - MARK_PITCH_PX * 2)
    } else if (markTop > viewBottom - MARK_PITCH_PX * 2) {
      scroller.scrollTop = Math.min(
        scroller.scrollHeight - railHeight,
        markTop - railHeight + MARK_PITCH_PX * 2,
      )
    }
  }, [activeIndex, railHeight, scrollable])

  const previewItem = hovered === null ? null : anchors[hovered]
  /** 预览浮层的垂直位置：跟随刻度，上下夹在容器内 */
  const previewTop = useMemo(() => {
    if (hovered === null) return 0
    const markCenter = RAIL_INSET_PX + hovered * MARK_PITCH_PX + MARK_PITCH_PX / 2
    const desired = markCenter - PREVIEW_HEIGHT_PX / 2
    return Math.min(Math.max(0, desired), Math.max(0, railHeight - PREVIEW_HEIGHT_PX))
  }, [hovered, railHeight])

  const jump = useCallback(
    (key: number) => {
      onJump(key)
      setHovered(null)
    },
    [onJump],
  )

  if (anchors.length < 2) return null

  return (
    <div
      className="turnnav"
      ref={rootRef}
      style={{ height: railHeight }}
      onMouseLeave={() => setHovered(null)}
    >
      {previewItem !== undefined && previewItem !== null && (
        <div className="turnnav-preview" style={{ top: previewTop }} role="tooltip">
          <span className="turnnav-preview-idx">{t('第 {n} 轮', { n: hovered! + 1 })}</span>
          <span className="turnnav-preview-text">{previewItem.text.slice(0, 160)}</span>
        </div>
      )}
      <div
        className={'turnnav-scroller' + (scrollable ? ' scrollable' : '')}
        ref={scrollerRef}
        onScroll={(event) => setScrollTop(event.currentTarget.scrollTop)}
      >
        <div className="turnnav-marks" style={{ height: totalHeight }}>
          {anchors.map((anchor, index) => (
            <button
              key={anchor.key}
              type="button"
              className={
                'turnnav-mark' +
                (index === activeIndex ? ' active' : '') +
                (index === hovered ? ' hovered' : '')
              }
              style={{ top: RAIL_INSET_PX + index * MARK_PITCH_PX }}
              title={anchor.text.slice(0, 80)}
              aria-label={t('跳到第 {n} 轮', { n: index + 1 })}
              aria-current={index === activeIndex ? 'true' : undefined}
              onMouseEnter={() => setHovered(index)}
              onFocus={() => setHovered(index)}
              onBlur={() => setHovered(null)}
              onClick={() => jump(anchor.key)}
            />
          ))}
        </div>
      </div>
      {/* 滚动时用渐隐遮住首尾刻度，暗示"还能滚"（与 DSH 的 mask 同意图） */}
      {scrollable && scrollTop > 2 && <div className="turnnav-fade top" />}
      {scrollable && <div className="turnnav-fade bottom" />}
    </div>
  )
}
