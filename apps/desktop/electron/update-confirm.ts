import { app, WebContentsView, type BrowserWindow } from 'electron'
import { join } from 'node:path'

export type UpdateAppearance = { locale: string; theme: string; accent: string }

/** 主窗口只能请求确认。由独立的本地页面回答，不加载工作台插件或主窗口的 preload。 */
export function showUpdateConfirmation(
  win: BrowserWindow, version: string, signal: AbortSignal, appearance?: UpdateAppearance,
): Promise<boolean> {
  return showConfirmation(win, { version }, signal, appearance)
}

export function showConfirmation(
  win: BrowserWindow, prompt: { version: string } | { title: string; body: string; accept: string },
  signal: AbortSignal, appearance?: UpdateAppearance,
): Promise<boolean> {
  const view = new WebContentsView({
    webPreferences: {
      preload: join(__dirname, 'update-confirm-preload.js'),
      sandbox: true, contextIsolation: true, nodeIntegration: false,
    },
  })
  view.setBackgroundColor('#00000000')
  const page = view.webContents
  const owner = win.webContents
  page.setWindowOpenHandler(() => ({ action: 'deny' }))
  page.on('will-navigate', event => event.preventDefault())
  const resize = () => {
    const { width, height } = win.getContentBounds()
    // 顶部留给原生标题栏和窗口按钮。
    view.setBounds({ x: 0, y: 38, width, height: Math.max(0, height - 38) })
  }
  return new Promise<boolean>((resolve, reject) => {
    let settled = false
    let shown = false
    const timer = setTimeout(() => finish(false, new Error('确认界面加载超时')), 10000)
    const cancel = () => finish(false)
    function finish(accepted: boolean, error?: Error) {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal.removeEventListener('abort', cancel)
      win.off('resize', resize)
      win.off('close', cancel)
      win.off('closed', cancel)
      owner.off('did-start-loading', cancel)
      owner.off('render-process-gone', cancel)
      if (shown && !win.isDestroyed()) win.contentView.removeChildView(view)
      if (!page.isDestroyed()) page.close()
      if (!owner.isDestroyed() && !win.isDestroyed()) owner.focus()
      if (error) reject(error)
      else resolve(accepted)
    }
    signal.addEventListener('abort', cancel, { once: true })
    win.once('close', cancel)
    win.once('closed', cancel)
    owner.once('did-start-loading', cancel)
    owner.once('render-process-gone', cancel)
    page.once('destroyed', cancel)
    page.once('render-process-gone', cancel)
    page.ipc.once('update-confirm:ready', event => {
      if (settled || event.senderFrame !== page.mainFrame) return
      clearTimeout(timer)
      resize()
      win.contentView.addChildView(view)
      shown = true
      win.on('resize', resize)
      page.focus()
    })
    page.ipc.on('update-confirm:answer', (event, answer: unknown) => {
      if (shown && event.senderFrame === page.mainFrame) finish(answer === true)
    })
    void page.loadFile(join(__dirname, 'renderer', 'update-confirm.html'), {
      query: {
        current: app.getVersion(), ...prompt,
        locale: appearance?.locale === 'en-US' ? 'en-US' : 'zh-CN',
        theme: appearance?.theme === 'dark' ? 'dark' : 'light',
        accent: typeof appearance?.accent === 'string' ? appearance.accent.slice(0, 7) : '',
      },
    }).catch(error => finish(false, error))
  })
}
