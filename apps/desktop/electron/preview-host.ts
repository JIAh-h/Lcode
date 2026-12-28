import { dialog, ipcMain, session, View, WebContentsView, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import { randomUUID } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import { normalizePath } from '@lcode/util'
import type { AgentRuntime } from '@lcode/lcode-desktop'
import type { PreviewBounds, PreviewMount, PreviewRef, PreviewStatus } from './preview-contract.ts'
import { readPreview, resolvePreviewPath, verifiedWrite } from './preview-files.ts'

const policy = [
  'sandbox allow-scripts',
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  'img-src data:',
  'font-src data:',
  'media-src data:',
  "connect-src 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
  "frame-src 'none'",
  "object-src 'none'",
  "base-uri 'none'",
  "worker-src 'none'",
].join('; ')

/** Exactly one live native view per workbench. Inactive tabs hold no executing page. */
export function installPreviewHost(owner: () => BrowserWindow | undefined, runtime: () => Promise<AgentRuntime>) {
  const grants = new Map<string, { sessionId: string; path: string }>()
  let current:
    | { id: string; file: PreviewRef; layout: (box: PreviewBounds | null) => void; close: () => void; fail: () => void }
    | undefined
  function windowFor(e: IpcMainInvokeEvent) {
    const win = owner()
    if (!win || win.isDestroyed() || win.webContents !== e.sender || e.senderFrame !== e.sender.mainFrame)
      throw Error('无效的预览请求')
    return win
  }
  async function document(file: PreviewRef) {
    if (!file || typeof file.sessionId !== 'string' || !file.sessionId) throw Error('无效的会话')
    const rt = await runtime()
    const root = rt.sessions.workspaceOf(file.sessionId)
    const selected = file.grant ? grants.get(file.grant) : undefined
    const trusted = !!root && rt.ctx.get('workspaceTrust').isTrusted(root)
    if (
      file.seq !== undefined &&
      (!trusted ||
        !root ||
        file.grant ||
        !verifiedWrite(rt.sessions.sessionServiceFor(file.sessionId).events(), file, root))
    )
      throw Error('无法确认本轮文件来源')
    const path = await resolvePreviewPath(
      file,
      root,
      selected?.sessionId === file.sessionId ? selected.path : undefined,
    )
    const doc = await readPreview(path, selected !== undefined || trusted)
    if (file.grant && grants.get(file.grant) !== selected) throw Error('请重新选择文件')
    if (root && trusted && !rt.ctx.get('workspaceTrust').isTrusted(root)) throw Error('工作区授权已变化')
    return doc
  }

  ipcMain.handle('preview:pick', async (e, sessionId: string) => {
    const win = windowFor(e)
    const rt = await runtime()
    const root = rt.sessions.workspaceOf(sessionId)
    const { filePaths } = await dialog.showOpenDialog(win, {
      properties: ['openFile', 'multiSelections'],
      ...(root ? { defaultPath: root } : {}),
    })
    windowFor(e)
    const files: PreviewRef[] = []
    const seen = new Set<string>()
    for (const file of filePaths.slice(0, 12)) {
      const path = normalizePath(await realpath(file))
      const key = process.platform === 'win32' ? path.toLowerCase() : path
      if (seen.has(key)) continue
      seen.add(key)
      const ref = { sessionId, path }
      // Workspace files use the same verification and trust revocation as the file tree.
      const inProject = root && (await resolvePreviewPath(ref, root).catch(() => null)) === path
      files.push(inProject ? ref : { ...ref, grant: randomUUID() })
    }
    windowFor(e)
    for (const file of files) if (file.grant) grants.set(file.grant, { sessionId, path: file.path })
    return files
  })
  ipcMain.handle('preview:release', (e, grant: string) => {
    windowFor(e)
    grants.delete(grant)
    if (current?.file.grant === grant) current.close()
  })
  ipcMain.handle('preview:read', (e, file: PreviewRef) => {
    windowFor(e)
    return document(file)
  })
  ipcMain.handle('preview:bounds', (e, id: string, rect: PreviewBounds | null) => {
    windowFor(e)
    if (current?.id === id) current.layout(rect)
  })
  ipcMain.handle('preview:close', (e, id: string) => {
    windowFor(e)
    if (current?.id === id) current.close()
  })
  ipcMain.handle('preview:mount', async (e, { id, file, version }: PreviewMount) => {
    const win = windowFor(e)
    const parent = win.webContents
    current?.close()
    const clip = new View()
    let view: WebContentsView | undefined
    let bounds: PreviewBounds | null = null
    let attached = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let valid = true
    const partition = 'output-' + randomUUID()
    const url = 'lcode-preview://' + partition + '/index.html'
    const status = (state: PreviewStatus['state']) => {
      if (valid && !parent.isDestroyed()) parent.send('preview:status', { id, state })
    }
    const layout = (box: PreviewBounds | null) => {
      bounds = box
      if (!view || !valid || win.isDestroyed()) return
      const zoom = parent.getZoomFactor()
      const size = win.getContentBounds()
      if (
        !box ||
        ![box.x, box.y, box.width, box.height, box.top, box.bottom].every(Number.isFinite) ||
        box.x < 0 ||
        box.width < 1 ||
        box.height < 1 ||
        box.height * zoom > size.height * 2
      ) {
        if (attached) win.contentView.removeChildView(clip)
        attached = false
        return
      }
      const x = Math.round(box.x * zoom),
        y = Math.round(box.y * zoom)
      const width = Math.min(size.width - x, Math.round(box.width * zoom))
      const height = Math.round(box.height * zoom)
      const top = Math.max(38, y, Math.ceil(box.top * zoom))
      const bottom = Math.min(size.height, y + height, Math.floor(box.bottom * zoom))
      if (width <= 0 || bottom <= top) {
        layout(null)
        return
      }
      clip.setBounds({ x, y: top, width, height: bottom - top })
      view.setBounds({ x: 0, y: y - top, width, height })
      if (!attached) win.contentView.addChildView(clip)
      attached = true
    }
    const close = () => {
      if (!valid) return
      layout(null)
      valid = false
      clearTimeout(timer)
      parent.off('did-start-loading', close)
      parent.off('render-process-gone', close)
      win.off('closed', close)
      current = undefined
      if (view && !view.webContents.isDestroyed()) {
        const wc = view.webContents
        clip.removeChildView(view)
        const profile = wc.session
        profile.protocol.unhandle('lcode-preview')
        // Keep the network deny rule installed until the renderer is gone.
        wc.once('destroyed', () => profile.webRequest.onBeforeRequest(null))
        wc.close({ waitForBeforeUnload: false })
      }
    }
    const fail = () => {
      status('failed')
      close()
    }
    current = { id, file, layout, close, fail }
    win.once('closed', close)
    parent.once('render-process-gone', close)
    parent.once('did-start-loading', close)
    try {
      const doc = await document(file)
      if (!valid) return
      if (!doc.canRun || doc.viewer !== 'html' || doc.truncated) throw Error('当前文件只能查看源码')
      if (doc.version !== version) {
        status('changed')
        close()
        return
      }
      const profile = session.fromPartition(partition, { cache: false })
      profile.setPermissionCheckHandler(() => false)
      profile.setPermissionRequestHandler((_wc, _perm, cb) => cb(false))
      profile.on('will-download', (ev) => ev.preventDefault())
      let served = false
      profile.protocol.handle('lcode-preview', (request) => {
        if (served || request.url !== url || request.method !== 'GET') return new Response(null, { status: 403 })
        served = true
        return new Response(doc.content, {
          headers: {
            'Content-Type': 'text/html; charset=utf-8',
            'Content-Security-Policy': policy,
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
            'Referrer-Policy': 'no-referrer',
          },
        })
      })
      profile.webRequest.onBeforeRequest((d, done) => {
        const allow =
          (d.resourceType === 'mainFrame' && d.url === url && !served) ||
          (['image', 'font', 'media'].includes(d.resourceType) && d.url.startsWith('data:'))
        if (!allow) status('blocked')
        done({ cancel: !allow })
      })
      view = new WebContentsView({
        webPreferences: {
          session: profile,
          sandbox: true,
          nodeIntegration: false,
          contextIsolation: true,
          webSecurity: true,
          webviewTag: false,
          disableDialogs: true,
          devTools: false,
        },
      })
      const wc = view.webContents
      clip.addChildView(view)
      wc.setWindowOpenHandler(() => {
        status('blocked')
        return { action: 'deny' }
      })
      wc.on('will-navigate', (ev) => {
        ev.preventDefault()
        status('blocked')
      })
      wc.on('will-attach-webview', (ev) => ev.preventDefault())
      wc.on('before-input-event', (_ev, input) => {
        if (input.type === 'keyDown' && input.key.length === 1 && input.key !== ' ') status('input')
      })
      wc.on('console-message', (_ev, level, message) => {
        if (level >= 3) status(/Content Security Policy|violates the following/i.test(message) ? 'blocked' : 'error')
      })
      wc.on('render-process-gone', fail)
      wc.on('unresponsive', fail)
      timer = setTimeout(fail, 12000)
      layout(bounds)
      await wc.loadURL(url)
      clearTimeout(timer)
      status('ready')
    } catch {
      fail()
    }
  })
  return {
    clear: () => {
      current?.close()
      grants.clear()
    },
    revoke: () => {
      const active = current
      if (!active || active.file.grant) return
      void runtime()
        .then((rt) => {
          const root = rt.sessions.workspaceOf(active.file.sessionId)
          if (active === current && (!root || !rt.ctx.get('workspaceTrust').isTrusted(root))) active.fail()
        })
        .catch(() => {
          if (active === current) active.fail()
        })
    },
  }
}
