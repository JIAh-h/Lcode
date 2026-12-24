import { useEffect, useState } from 'react'
import type { BrowserPreview as Frame } from '../../electron/ui-preview.ts'
import { t } from '../i18n/index.ts'
import { Glyph } from './WorkspaceArt.tsx'
import { uiOp } from '../store/replayTimeline.ts'
import '../styles/browser-preview.css'

/** Keep only the visible session's latest thumbnail, independent of replay and model context. */
export function BrowserPreview({sessionId, stop}: {sessionId:string; stop:()=>void}) {
  const [current,setCurrent] = useState<Frame>()
  const [folded,setFolded] = useState(false)
  useEffect(() => {
    let timeout: ReturnType<typeof setTimeout>
    const unsubscribe = window.lcode?.onBrowserPreview?.(frame => {
      if (frame.sessionId !== sessionId) return
      clearTimeout(timeout)
      if (!frame.index && !frame.done) setFolded(false)
      setCurrent(previous => {
        if (frame.done && previous?.callId !== frame.callId) return previous
        if (frame.done === 'stopped') return frame
        if (frame.index && previous?.callId === frame.callId && frame.frame === undefined) return {...previous,...frame}
        return frame
      })
      timeout = setTimeout(()=>setCurrent(undefined), frame.done ? 6500 : 50000)
    })
    return () => { clearTimeout(timeout); unsubscribe?.() }
  },[sessionId])
  if (!current || current.sessionId !== sessionId) return null
  const {target,mobile,index,total,done,point,frame,op,label} = current
  const status = done ? t(done === 'passed' ? '已验证' : done === 'failed' ? '未通过' : done === 'stopped' ? '已中止' : '待验证')
    : op ? t(uiOp[op] ?? op) : t('正在打开页面')
  return <aside className="browser-peek" aria-label={t('浏览器预览')} data-state={done ?? 'running'} data-folded={folded}>
    <header>
      <button className="browser-peek-toggle" onClick={()=>setFolded(!folded)} aria-expanded={!folded}
        title={t('收起或展开浏览器预览')}>
        <span className="browser-peek-dot" />
        <b>{folded ? status : t('浏览器预览')}</b>
        <span className="browser-peek-steps">{index} / {total}</span>
        <Glyph name="chevron" size={14}/>
      </button>
      {!folded && <code title={target}>{target.replace(/^http:\/\//,'')}</code>}
      {done ? <button aria-label={t('关闭预览')} onClick={()=>setCurrent(undefined)}><Glyph name="close" size={15}/></button> :
        <button className="browser-peek-stop" onClick={stop} title={t('暂停本轮任务')}>{t('暂停')}</button>}
    </header>
    {!folded && <>
      <div className="browser-peek-canvas">
        {frame ? <div className="browser-peek-viewport" data-mobile={mobile}>
          <img src={'data:image/jpeg;base64,' + frame} alt={t('测试页面预览')} draggable={false}/>
          {point && <span className="browser-peek-pointer" style={{left:point.x*100+'%', top:point.y*100+'%'}}>
            <i key={index}/><svg width="17" height="19" viewBox="0 0 18 20" aria-hidden="true">
              <path d="M2 2 16 12 9.3 12.7 6 18Z" fill="currentColor" stroke="white" strokeWidth="1.6" strokeLinejoin="round"/>
            </svg>
          </span>}
        </div> : <span>{t(done ? '无可用画面' : '等待安全预览')}</span>}
      </div>
      <footer>
        <span role="status">{status}</span>
        <span>{label}</span>
        <span>{mobile ? '400 × 800' : '1280 × 800'}</span>
      </footer>
      <div className="browser-peek-track"><div style={{width:index/total*100+'%'}}/></div>
    </>}
  </aside>
}
