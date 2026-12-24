/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
import { BaseWindow, session, WebContentsView } from 'electron'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import type { Image, Launch, Step } from '@lcode/tool-ui'
import type { BrowserPreview } from './ui-preview.ts'

/** Serialized into a dedicated world. Only a validated data object crosses this boundary. */
function inspect(step: Step, origin: string, act: boolean) {
  if (location.origin !== origin) throw Error('目标已变化')
  const plain = (s: string | null | undefined) => (s ?? '').replace(/\s+/g, ' ').trim()
  const name = (e: HTMLElement) => plain(e.getAttribute('aria-label') ||
    (e instanceof HTMLInputElement || e instanceof HTMLTextAreaElement || e instanceof HTMLSelectElement ? e.labels?.[0]?.innerText : '') ||
    e.getAttribute('placeholder') || e.innerText || e.getAttribute('title'))
  const secret = (e: HTMLElement) => /password|one-time-code|cc-|口令|密码|密钥|验证码|token|secret|passcode|credit.card|otp/i.test(
    [e.getAttribute('type'), e.id, e.getAttribute('name'), e.getAttribute('autocomplete'), e.getAttribute('aria-label'), e.getAttribute('placeholder'),
      e instanceof HTMLInputElement ? e.labels?.[0]?.innerText : ''].join(' '))
  const elements = document.querySelectorAll<HTMLElement>('body *')
  if (elements.length > 5000) throw Error('页面元素过多，无法确认唯一目标')
  const visible = (el: HTMLElement) => {
    const box = el.getBoundingClientRect()
    return box.width > 0 && box.height > 0 && el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
  }
  const onTop = (el: HTMLElement) => {
    const box = el.getBoundingClientRect()
    const x = (Math.max(box.left,0) + Math.min(box.right,innerWidth)) / 2
    const y = (Math.max(box.top,0) + Math.min(box.bottom,innerHeight)) / 2
    return el.contains(document.elementFromPoint(x,y))
  }
  const interactive = 'button,a[href],input,select,textarea,[role=button],[role=link],[role=checkbox],[role=tab],[role=menuitem]'
  const items: string[] = [innerWidth + '×' + innerHeight]
  const found: HTMLElement[] = []
  let masked = false
  for (const el of elements) {
    if (!(el instanceof HTMLElement) || !visible(el)) continue
    if (secret(el) || el.matches('iframe,object,embed')) { masked = true; continue }
    const control = el.matches(interactive)
    const named = step.target?.startsWith('#') && el.id === step.target.slice(1)
    if (!named && !control && el.childElementCount && !el.matches('h1,h2,h3,[role=status],[role=alert]')) continue
    const label = name(el)
    if (items.length < 60 && (label || el.id))
      items.push([el.getAttribute('role') || el.localName, el.id && '#' + el.id, label.slice(0,100),
        el.matches(':disabled,[aria-disabled=true]') && '禁用', el.matches(':checked,[aria-checked=true]') && '已选'].filter(Boolean).join(' '))
    if (!step.target || !(named || (!step.target.startsWith('#') && label === step.target))) continue
    if (control || step.op === 'wait' || step.op === 'assert') found.push(el)
  }
  if (found.length > 1) throw Error('匹配到多个控件，请指定唯一 #id')
  const el = found[0]
  if (act && step.op === 'scroll') window.scrollBy({ top: innerHeight * (step.value === 'up' ? -0.75 : 0.75), behavior: 'instant' })
  if (act && ['click','fill','press'].includes(step.op)) {
    // Only retry while locating the control. Never re-click on lost acknowledgement.
    if (!el || el.matches(':disabled,[aria-disabled=true]')) return { items, match:false, masked, retry:'控件不可操作' }
    if (el.matches('input[type=file],input[type=hidden]')) throw Error('控件不可操作')
    el.scrollIntoView({ block: 'center', behavior: 'instant' })
    if (!onTop(el)) return { items, match:false, masked, retry:'控件已被遮挡' }
    if (step.op === 'click') el.click()
    else if (step.op === 'fill') {
      if (el instanceof HTMLSelectElement) {
        if (![...el.options].some(o => o.value === step.value && !o.disabled)) throw Error('选项不可用')
      } else if (!(el instanceof HTMLTextAreaElement || (el instanceof HTMLInputElement &&
        ['text','search','email','number','url'].includes(el.type))) || el.readOnly) throw Error('禁止填写该控件')
      el.value = step.value!
      el.dispatchEvent(new Event('input', { bubbles: true }))
      el.dispatchEvent(new Event('change', { bubbles: true }))
    } else {
      el.focus()
      if (document.activeElement !== el) throw Error('无法聚焦目标控件')
    }
  }
  const match = !!el && onTop(el)
  const box = match && el?.getBoundingClientRect()
  const point = box ? {
    x: (Math.max(0,box.left) + Math.min(innerWidth,box.right)) / (2*innerWidth),
    y: (Math.max(0,box.top) + Math.min(innerHeight,box.bottom)) / (2*innerHeight),
  } : undefined
  return { items, match, masked, point }
}

export function browserDriver(save: (png: Buffer) => Image, preview?: (frame: BrowserPreview) => void): Launch {
  return async (plan, signal, request) => {
    const origin = new URL(plan.target).origin
    const profile = session.fromPartition('ui-' + randomUUID(), { cache: false })
    const allowed = (url: string) => {
      try {
        const u = new URL(url)
        return u.protocol === 'http:' && u.origin === origin && !u.username && !u.password
      } catch { return false }
    }
    const errors = new Set<string>()
    const report = (s: string) => { if (errors.size < 5) errors.add(s) }
    profile.setPermissionCheckHandler(() => false)
    profile.setPermissionRequestHandler((_wc, _p, answer) => answer(false))
    profile.on('will-download', e => e.preventDefault())
    await profile.setProxy({ mode: 'direct' })
    signal.throwIfAborted()
    const view = new WebContentsView({ webPreferences: { session: profile, sandbox: true, contextIsolation: true,
      nodeIntegration: false, webSecurity: true, webviewTag: false, backgroundThrottling: false, disableDialogs: true,
      offscreen: true } })
    const wc = view.webContents
    const size = { width: plan.mobile ? 400 : 1280, height: 800 }
    const owner = new BaseWindow({ ...size, show: false, frame: false, useContentSize: true, enableLargerThanScreen: true })
    owner.contentView.addChildView(view)
    view.setBounds({ x: 0, y: 0, ...size })
    wc.setWindowOpenHandler(() => { report('已阻止新窗口'); return { action: 'deny' } })
    wc.on('will-navigate', (e, url) => { if (!allowed(url)) e.preventDefault() })
    wc.on('login', (event, _details, _auth, callback) => { event.preventDefault(); callback() })
    wc.on('console-message', (_e, level) => { if (level >= 3) report('页面控制台错误') })
    const stop = () => {
      if (!wc.isDestroyed() && wc.debugger.isAttached()) wc.debugger.detach()
      if (!wc.isDestroyed()) wc.close({ waitForBeforeUnload: false })
      if (!owner.isDestroyed()) owner.destroy()
    }
    signal.addEventListener('abort', stop, { once: true })
    let index = 0
    const publish = (data: Partial<BrowserPreview>) => {
      if (!preview || !request) return
      try { preview({ ...request, target:plan.target, mobile:plan.mobile, total:plan.steps.length, index, ...data }) }
      catch { /* A closed preview cannot affect the approved action. */ }
    }
    const close: import('@lcode/tool-ui').Driver['close'] = async (done = 'stopped') => {
      publish({done})
      signal.removeEventListener('abort', stop)
      stop()
      await profile.closeAllConnections()
      await profile.clearStorageData()
      profile.webRequest.onBeforeRequest(null)
      profile.webRequest.onHeadersReceived(null)
      profile.webRequest.onCompleted(null)
      profile.webRequest.onErrorOccurred(null)
    }
    const evaluate = async (step: Step, act: boolean): Promise<ReturnType<typeof inspect>> => {
      signal.throwIfAborted()
      if (wc.isDestroyed() || !allowed(wc.getURL())) throw Error('已失去授权页面')
      // Electron replaces uncaught isolated-world errors with a generic message.
      // Keep the control-level diagnosis without leaking arbitrary page exception data.
      const invoke = '(' + inspect.toString() + ')(...' + JSON.stringify([step, origin, act]) + ')'
      const code = '(() => { try { return ' + invoke + ' } catch (e) { return { failure: String(e.message).slice(0,80) } } })()'
      const result: ReturnType<typeof inspect> | {failure:string} = await wc.executeJavaScriptInIsolatedWorld(1001, [{ code }])
      if ('failure' in result) throw Error('界面检查失败 · ' + result.failure)
      return result
    }
    const settle = async () => {
      signal.throwIfAborted()
      // Synchronize with real rendering instead of sleeping a fixed interval after every action.
      await wc.executeJavaScriptInIsolatedWorld(1001, [{code:
        'new Promise(resolve => { const timer=setTimeout(resolve,200); requestAnimationFrame(()=>requestAnimationFrame(()=>{ clearTimeout(timer);resolve() })) })'
      }])
    }
    try {
      signal.throwIfAborted()
      // Initialize the renderer before attaching Electron's debugger (attaching earlier crashes Electron 33),
      // and override device metrics so Windows screen clamping (e.g. 1024x720 on CI) cannot shrink the viewport.
      await wc.loadURL('about:blank')
      signal.throwIfAborted()
      wc.debugger.attach('1.3')
      await wc.debugger.sendCommand('Emulation.setDeviceMetricsOverride', {
        width: size.width, height: size.height, deviceScaleFactor: 1, mobile: false,
      })
      signal.throwIfAborted()
      profile.webRequest.onBeforeRequest((r, done) => {
        const cancel = signal.aborted || !allowed(r.url) || r.resourceType === 'subFrame'
        if (cancel && !signal.aborted) report('已阻止非授权请求')
        done({ cancel })
      })
      profile.webRequest.onHeadersReceived((r, done) => {
        const headers = { ...r.responseHeaders }
        const key = Object.keys(headers).find(k => k.toLowerCase() === 'content-security-policy') ?? 'Content-Security-Policy'
        headers[key] = [...(headers[key] ?? []), "default-src 'self' 'unsafe-inline' 'unsafe-eval' data: blob:; connect-src 'self'; frame-src 'none'; object-src 'none'; worker-src 'none'; form-action 'self'; base-uri 'self'"]
        done({ responseHeaders: headers })
      })
      profile.webRequest.onCompleted(r => { if (r.statusCode >= 400) report('HTTP ' + r.statusCode + ' · ' + r.resourceType) })
      profile.webRequest.onErrorOccurred(r => { if (r.error !== 'net::ERR_ABORTED') report('请求失败 · ' + r.resourceType) })
      publish({})
      await wc.loadURL(plan.target)
      await settle()
      return {
        close,
        async step(step) {
          index++
          const action = {op:step.op, label:step.target ?? ''}
          publish(action)
          const end = Date.now() + 4000
          let result = await evaluate(step, true)
          while (result.retry) {
            if (Date.now() >= end) throw Error(result.retry)
            await delay(90, undefined, {signal})
            result = await evaluate(step, true)
          }
          const actionPoint = result.point
          if (step.op === 'press') {
            signal.throwIfAborted()
            wc.sendInputEvent({ type: 'keyDown', keyCode: step.value! })
            wc.sendInputEvent({ type: 'keyUp', keyCode: step.value! })
          }
          if (['click','fill','scroll','press'].includes(step.op)) {
            await settle()
            result = await evaluate({ op: 'observe' }, false)
          }
          while ((step.op === 'assert' || step.op === 'wait') && !result.match && Date.now() < end) {
            await delay(100, undefined, { signal })
            result = await evaluate(step, false)
          }
          const required = step.op === 'screenshot'
          if (result.masked) publish({ ...action, frame:'' })
          if (required && result.masked) throw Error('页面含敏感控件或无法安全截图')
          if (!result.masked && (required || (preview && request))) {
            const image = await wc.capturePage({ x: 0, y: 0, ...size }, { stayAwake: true, stayHidden: true })
            signal.throwIfAborted()
            if (image.isEmpty() || (await evaluate({op:'observe'},false)).masked) {
              publish({ ...action, frame:'' })
              if (required) throw Error('无法安全截图')
            } else {
              const point = result.point ?? actionPoint
              if (preview && request) {
                const width = Math.min(image.getSize().width, plan.mobile ? 400 : 900)
                const frame = image.resize({width}).toJPEG(78)
                if (frame.length <= 512 * 1024) publish({ ...action, frame:frame.toString('base64'), ...(point ? { point } : {}) })
              }
              if (required) return { ...result, image: save(image.toPNG()), errors: [...errors] }
            }
          }
          return { ...result, errors: [...errors] }
        },
      }
    } catch (error) { await close(); throw error }
  }
}
