import { useLayoutEffect, useRef } from 'react'
import { createRoot } from 'react-dom/client'
import { Glyph } from './components/WorkspaceArt.tsx'
import { setLocale, t } from './i18n/index.ts'
import { accents, preferences } from './store/appearance.ts'
import './styles/app.css'
import './styles/settings.css'
import './styles/update-confirm.css'

declare global {
  interface Window {
    updatePrompt: { ready(): void; answer(install: boolean): void }
  }
}

const params = new URLSearchParams(location.search)
const root = document.documentElement
root.dataset.theme = params.get('theme') === 'dark' ? 'dark' : 'light'
const { accent } = preferences({ accent: params.get('accent') })
root.dataset.accent = accent === accents[0] ? 'default' : 'custom'
root.style.setProperty('--personal-accent', accent)
setLocale(params.get('locale') === 'en-US' ? 'en-US' : 'zh-CN')

function UpdateConfirmation() {
  const title = params.get('title')
  const ref = useRef<HTMLDialogElement>(null)
  const later = useRef<HTMLButtonElement>(null)
  const cancel = () => window.updatePrompt.answer(false)
  useLayoutEffect(() => {
    ref.current?.showModal()
    later.current?.focus()
    window.updatePrompt.ready()
  }, [])

  return (
    <dialog ref={ref} className="overlay update-confirm" aria-labelledby="update-title" aria-describedby="update-detail"
      onCancel={cancel} onClick={event => { if (event.target === event.currentTarget) cancel() }}>
      <div className="modal">
        <header>
          <span className="update-symbol"><Glyph name={title ? 'automation' : 'restart'} size={22} /></span>
          <div>
            <h3 id="update-title">{title ? t(title) : t('重启以完成更新？')}</h3>
            {!title && <div className="update-versions">Lcode v{params.get('current')} <span>→</span> <strong>v{params.get('version')}</strong></div>}
          </div>
          <button className="dismiss" aria-label={t('关闭')} onClick={cancel}>×</button>
        </header>
        <p id="update-detail">{title ? params.get('body') : <>{t('重启会中断正在运行的任务。')}<br />{t('选择“稍后”可继续工作，退出时不会自动安装更新。')}</>}</p>
        <footer className="update-actions">
          <button ref={later} className="btn" onClick={cancel}>{title ? t('取消') : t('稍后')}</button>
          <button className="btn primary" onClick={() => window.updatePrompt.answer(true)}>{title ? t(params.get('accept')!) : t('重启并安装')}</button>
        </footer>
      </div>
    </dialog>
  )
}

createRoot(document.getElementById('root')!).render(<UpdateConfirmation />)
