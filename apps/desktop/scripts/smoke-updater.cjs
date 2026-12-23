/**
 * Windows 离线回归。使用真实 Electron、preload、NSIS 更新器与本地 HTTP 源。
 * 响应体只是测试文本，拦截安装器启动，测试不安装软件，不使用正式版缓存。
 */
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const { createHash } = require('node:crypto')
const { createServer } = require('node:http')
const { once } = require('node:events')
const desktop = path.resolve(__dirname, '..')

if (!process.versions.electron) {
  if (process.platform !== 'win32') throw new Error('NSIS 更新回归需要 Windows')
  const out = path.resolve(desktop, '../../out')
  fs.mkdirSync(out, { recursive: true })
  const dir = fs.mkdtempSync(path.join(out, 'update-smoke-'))
  try {
    const { buildSync } = require('esbuild')
    const opts = { absWorkingDir: desktop, bundle: true, external: ['electron'], platform: 'node', format: 'cjs' }
    const vite = path.join(path.dirname(require.resolve('vite/package.json')), 'bin', 'vite.js')
    const ui = spawnSync(process.execPath, [vite, 'build', '--outDir', path.join(dir, 'renderer')], {
      cwd: desktop, windowsHide: true, encoding: 'utf8',
    })
    assert.equal(ui.status, 0, String(ui.error || ui.stderr))
    buildSync({ ...opts, entryPoints: ['electron/preload.ts'], outfile: path.join(dir, 'preload.cjs') })
    buildSync({ ...opts, entryPoints: ['electron/update-confirm-preload.ts'], outfile: path.join(dir, 'update-confirm-preload.js') })
    buildSync({ ...opts, stdin: {
      contents: "export * from './electron/updater.ts'; export { autoUpdater } from 'electron-updater'",
      resolveDir: desktop, loader: 'ts',
    }, outfile: path.join(dir, 'updater.cjs') })
    const electron = require('./prepare-electron.cjs')()
    for (const mode of ['check', 'download', 'cancel', 'install']) {
      const data = path.join(dir, mode)
      fs.mkdirSync(data)
      const result = spawnSync(electron, ['--user-data-dir=' + data, __filename], {
        timeout: 60000, windowsHide: true, encoding: 'utf8',
        env: { ...process.env, ELECTRON_RUN_AS_NODE: undefined, PORTABLE_EXECUTABLE_DIR: undefined,
          LOCALAPPDATA: data, LCODE_HOME: data, LCODE_TEST_DIR: dir, LCODE_TEST_MODE: mode },
      })
      assert.equal(result.status, 0, String(result.error || result.stderr || result.stdout))
      const report = JSON.parse(fs.readFileSync(path.join(data, 'result.json'), 'utf8'))
      console.log(mode, report)
      assert.equal(report.packages, mode === 'check' ? 0 : 1)
      assert.deepEqual(report.installs, mode === 'install' ? [false] : [])
      assert.equal(report.confirmations, mode === 'cancel' ? 6 : mode === 'install' ? 1 : 0)
    }
  } finally {
    if (path.dirname(dir) === out) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  }
} else {
  const { app, BrowserWindow, dialog } = require('electron')
  const dir = process.env.LCODE_TEST_DIR
  const mode = process.env.LCODE_TEST_MODE
  const data = path.join(dir, mode)
  const report = { packages: 0, installs: [], confirmations: 0 }
  const body = Buffer.from('Lcode update smoke test. Non-executable fixture.')
  const sha512 = createHash('sha512').update(body).digest('base64')
  const feed = createServer((req, res) => {
    const url = req.url.split('?')[0]
    if (url === '/latest.yml') {
      res.end(JSON.stringify({ version: '0.1.7', files: [{ url: 'fixture.exe', sha512, size: body.length }], path: 'fixture.exe', sha512 }))
    } else if (url === '/fixture.exe') {
      report.packages++
      res.setHeader('Content-Length', body.length)
      res.end(body)
    } else {
      res.writeHead(404).end()
    }
  })
  app.disableHardwareAcceleration()
  Object.defineProperty(app, 'isPackaged', { value: true })
  app.getVersion = () => '0.1.6'
  app.whenReady().then(async () => {
    feed.listen(0, '127.0.0.1')
    await once(feed, 'listening')
    process.env.LCODE_UPDATE_FEED = 'http://127.0.0.1:' + feed.address().port
    const { autoUpdater, registerUpdateIpc, initAutoUpdate } = require(path.join(dir, 'updater.cjs'))
    autoUpdater.disableDifferentialDownload = true
    autoUpdater.updateConfigPath = path.join(data, 'updater.yml')
    fs.writeFileSync(path.join(data, 'updater.yml'), 'updaterCacheDirName: lcode-test\n')
    autoUpdater.doInstall = opts => { report.installs.push(opts.isSilent); return true }
    dialog.showMessageBox = async () => { throw Error('更新确认不应调用系统弹窗') }
    const win = new BrowserWindow({
      show: false, webPreferences: { sandbox: true, contextIsolation: true, preload: path.join(dir, 'preload.cjs') },
    })
    initAutoUpdate(() => win, mode === 'check')
    registerUpdateIpc()
    await win.loadURL('data:text/html,<title>Update test</title>')
    assert.equal(await win.webContents.executeJavaScript('typeof window.updatePrompt'), 'undefined')
    const invoke = code => win.webContents.executeJavaScript('window.lcode.update.' + code)
    assert.equal((await invoke('state()')).status, 'idle')
    if (mode === 'check') await once(autoUpdater, 'update-available')
    const checked = await invoke(mode === 'check' ? 'state()' : 'check()')
    assert.equal(checked.status, 'available', JSON.stringify(checked))
    if (autoUpdater.downloadPromise) await autoUpdater.downloadPromise
    if (mode !== 'check') {
      await invoke('install("0.1.7")')
      await invoke('download("0.1.6")')
      assert.equal(report.packages, 0)
      await invoke('download("0.1.7")')
      const state = await invoke('state()')
      assert.equal(state.status, 'downloaded', JSON.stringify(state))
      assert.equal((await invoke('check()')).status, 'downloaded')
    }
    app.on('quit', () => {
      fs.writeFileSync(path.join(data, 'result.json'), JSON.stringify(report))
      feed.close()
    })
    async function confirm(action) {
      const dark = action === 'dismiss'
      const appearance = dark ? { locale: 'en-US', theme: 'dark', accent: '#7C3AED' } : {}
      const pending = invoke('install("0.1.7", ' + JSON.stringify(appearance) + ')')
      for (let n = 0; n < 200 && !win.contentView.children.length; n++) {
        await new Promise(resolve => setTimeout(resolve, 40))
      }
      assert.equal(win.contentView.children.length, 1, '更新确认页未显示')
      const view = win.contentView.children[0]
      const page = view.webContents
      assert.equal(view.getBounds().y, 38)
      const run = code => page.executeJavaScript(code)
      assert.equal(await run('typeof window.lcode'), 'undefined')
      assert.equal(await run('document.documentElement.dataset.theme'), dark ? 'dark' : 'light')
      assert.equal(await run('document.activeElement.textContent'), dark ? 'Later' : '稍后')
      assert.match(await run('document.body.innerText'), /v0\.1\.6.*v0\.1\.7/)
      assert.equal(await run('document.querySelector("dialog").open'), true)
      assert.equal(await run('getComputedStyle(document.documentElement).getPropertyValue("--personal-accent")'),
        dark ? '#7C3AED' : '#2563EB')
      report.confirmations++
      await invoke('install("0.1.7")')
      assert.equal(win.contentView.children.length, 1)
      assert.deepEqual(report.installs, [])
      if (action === 'close') { win.close(); return }
      if (action === 'escape') {
        page.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' })
        page.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' })
      } else if (action === 'destroy') page.close()
      else {
        const selector = { later: '.btn:not(.primary)', install: '.primary', dismiss: '.dismiss', mask: 'dialog' }[action]
        // 回答后窗口会被销毁，避免在已关闭的页面上等待脚本回传。
        await run(`void setTimeout(() => document.querySelector("${selector}").click(), 50)`)
      }
      if (action === 'install') return
      await pending
      assert.equal(win.contentView.children.length, 0)
      assert.equal((await invoke('state()')).status, 'downloaded')
      assert.deepEqual(report.installs, [])
    }
    if (mode === 'cancel') {
      await invoke('install("0.1.6")')
      for (const action of ['later', 'dismiss', 'mask', 'escape', 'destroy', 'close']) await confirm(action)
      return
    }
    if (mode === 'install') await confirm('install')
    if (mode !== 'install') win.close()
  }).catch(err => {
    console.error(err)
    app.exit(1)
  })
}
