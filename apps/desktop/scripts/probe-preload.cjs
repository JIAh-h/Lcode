// 在沙箱窗口加载刚构建的 preload，使用本进程的回显 IPC，不接触用户会话。
const { join } = require('node:path')
const { strict: assert } = require('node:assert')

if (!process.versions.electron) {
  const { mkdtempSync, rmSync } = require('node:fs')
  const { tmpdir } = require('node:os')
  const { spawnSync } = require('node:child_process')
  const profile = mkdtempSync(join(tmpdir(), 'lcode-preload-'))
  try {
    const env = { ...process.env }
    delete env.ELECTRON_RUN_AS_NODE
    const result = spawnSync(require('./prepare-electron.cjs')(), [`--user-data-dir=${profile}`, __filename], {
      stdio: 'inherit', windowsHide: true, timeout: 30_000, env,
    })
    if (result.error) throw result.error
    process.exitCode = result.status ?? 1
  } finally {
    rmSync(profile, { recursive: true, force: true, maxRetries: 5 })
  }
} else {
  const { app, BrowserWindow, ipcMain } = require('electron')
  app.enableSandbox()
  app.disableHardwareAcceleration()
  app.whenReady().then(async () => {
    const window = new BrowserWindow({
      show: false,
      webPreferences: {
        sandbox: true, contextIsolation: true, nodeIntegration: false,
        preload: join(__dirname, '..', 'dist', 'preload.js'),
      },
    })
    const routes = ['lcode:session.rewindSend', 'lcode:session.retryTurn', 'lcode:session.checkpoint.restore']
    for (const channel of routes) ipcMain.handle(channel, (_, data) => [channel, data.session_id])
    window.webContents.on('preload-error', (_, path, error) => console.error(path, error))
    window.webContents.on('render-process-gone', (_, details) => console.error('renderer', details.reason, details.exitCode))
    await window.loadURL('data:text/html,<html></html>')
    assert.equal(await window.webContents.executeJavaScript(
      'window.lcode?.sandboxed === true && typeof require === "undefined" && typeof process === "undefined"'
    ), true, '预加载脚本未在隔离的沙箱中运行')
    const calls = await window.webContents.executeJavaScript(`
      Promise.all(['rewindSend', 'retryTurn', 'restoreCheckpoint'].map(
        name => window.lcode.session[name]({ session_id: 'probe' })
      ))
    `)
    assert.deepEqual(calls, routes.map(channel => [channel, 'probe']))
    console.log('preload IPC OK')
    app.exit(0)
  }).catch(error => {
    console.error(error)
    app.exit(1)
  })
}
