// Offline workbench layout test, with the desktop history bridge replaying 40 + 20 turns.
const fs = require('node:fs')
const { join } = require('node:path')
const { tmpdir } = require('node:os')
const { spawnSync } = require('node:child_process')
const { setTimeout: wait } = require('node:timers/promises')
const assert = require('node:assert/strict')

if (!process.versions.electron) {
  const dir = fs.mkdtempSync(join(tmpdir(), 'lcode-turns-'))
  const env = { ...process.env, NODE_ENV: 'production', LCODE_HOME: join(dir, 'home'), TURN_NAV_ROOT: dir }
  delete env.ELECTRON_RUN_AS_NODE
  delete env.VITE_DEV_SERVER_URL
  try {
    const result = spawnSync(
      process.env.PREVIEW_ELECTRON || require('./prepare-electron.cjs')(),
      ['--user-data-dir=' + join(dir, 'profile'), __filename],
      { env, windowsHide: true, stdio: 'inherit', timeout: 60000 },
    )
    if (result.error) throw result.error
    assert.equal(result.status, 0)
    assert.ok(fs.existsSync(join(dir, 'passed')))
  } finally {
    setTimeout(() => {}, 2400)
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 12, retryDelay: 200 })
  }
} else {
  const { app, BrowserWindow, ipcMain } = require('electron')
  const dir = process.env.TURN_NAV_ROOT
  assert.equal(process.env.LCODE_HOME, join(dir, 'home'))
  app.disableHardwareAcceleration()
  app.on('browser-window-created', (_, w) => w.setOpacity(0))
  app.on('web-contents-created', (_, wc) => wc.setBackgroundThrottling(false))
  require('../dist/main.js')
  async function run() {
    await app.whenReady()
    while (!BrowserWindow.getAllWindows().length) await wait(50)
    const win = BrowserWindow.getAllWindows()[0]
    const wc = win.webContents
    const js = (expr) => wc.executeJavaScript(expr)
    const api = (method, arg) => js('window.lcode.' + method + '(' + JSON.stringify(arg) + ')')
    const click = (sel) => js('document.querySelector(' + JSON.stringify(sel) + ').click()')
    const until = async (expr) => {
      for (let i = 0; i < 100; i++) {
        if (await js(expr)) return
        await wait(65)
      }
      throw Error(expr + ' ' + (await js('document.body.innerText.slice(-450)')))
    }
    const capture = async (name) => {
      if (!process.env.PREVIEW_CAPTURE) return
      const out = join(__dirname, '../../../out/turn-nav')
      fs.mkdirSync(out, { recursive: true })
      fs.writeFileSync(join(out, name + '.png'), (await wc.capturePage()).toPNG())
    }
    await until('!!window.lcode?.session && !!document.querySelector(".shell")')
    win.setSize(1536, 824)
    const project = join(dir, 'Lcode')
    fs.mkdirSync(project)
    fs.writeFileSync(join(project, 'README.md'), '# Lcode')
    const { session_id } = await api('session.create', { cwd: project, title: '会话导航与文件预览' })
    const snapshot = await api('session.open', session_id)
    const turns = Array.from({ length: 60 }, (_, i) => {
      const turn = i + 1
      const event = (n, type, data) => ({ seq: i * 4 + n, time: Date.now(), type, data })
      const code = [
        '1. 启动本地服务',
        '   ' + String.fromCharCode(96).repeat(3) + 'sh',
        '   python -m http.server 8123',
        '   ' + String.fromCharCode(96).repeat(3),
        '2. 在浏览器中预览',
      ].join('\n')
      return [
        event(1, 'turn/start', { turn }),
        event(2, 'user/message', { role: 'user', content: '查看第 ' + turn + ' 轮的文件与运行结果' }),
        event(3, 'assistant/message', {
          turn,
          step: 1,
          message: { role: 'assistant', content: [{ type: 'text', text: code }] },
        }),
        event(4, 'turn/end', { turn, reason: 'completed' }),
      ]
    })
    ipcMain.removeHandler('lcode:session.open')
    ipcMain.handle('lcode:session.open', () => ({ ...snapshot, events: turns.slice(20).flat(), has_more_events: true }))
    ipcMain.removeHandler('lcode:session.pageHistory')
    ipcMain.handle('lcode:session.pageHistory', async (_e, req) => {
      assert.equal(req.before_seq, 81)
      await wait(90)
      return { events: turns.slice(0, 20).flat(), has_more_events: false }
    })
    await js('location.hash=' + JSON.stringify('#/sessions/' + session_id))
    await until('document.querySelectorAll(".turnnav-mark").length===40')
    const measure = () =>
      js(
        '(' +
          function () {
            const rect = (selector) => document.querySelector(selector)?.getBoundingClientRect()
            const chat = rect('.stream'),
              rail = rect('.turnnav'),
              body = rect('.col'),
              side = rect('.right')
            return {
              gap: Math.round(chat.right - rail.right),
              top: Math.round(rail.top - chat.top),
              bottom: Math.round(chat.bottom - rail.bottom),
              clear: Math.round(rail.left - body.right),
              side: side?.width,
              codes: document.querySelectorAll('.md-code').length,
              earlier: !!document.querySelector('.ssmore'),
              active: document.querySelector('.turnnav-mark.active')?.ariaLabel,
              overflow: document.querySelector('.stream').scrollWidth - document.querySelector('.stream').clientWidth,
            }
          }.toString() +
          ')()',
      )
    async function check(label) {
      await wait(200)
      const m = await measure()
      console.log(label, JSON.stringify(m))
      await capture(label)
      assert.ok(m.gap >= 6 && m.gap <= 24 && m.top >= 0 && m.bottom >= 0 && m.clear >= 0 && m.overflow === 0, label)
      return m
    }
    await click('.ptoggle')
    const opened = await check('panel')
    assert.equal(opened.codes, 40)
    assert.equal(opened.earlier, true)
    await js(
      'document.querySelector(".splitter-right").dispatchEvent(new KeyboardEvent("keydown",{key:"ArrowLeft",bubbles:true}))',
    )
    assert.ok((await check('resized')).side > opened.side)
    await click('.ptoggle')
    await check('closed')
    win.setSize(960, 600)
    await click('.ptoggle')
    await check('narrow')
    await js('document.querySelector(".stream").scrollTop=0')
    await wait(180)
    const anchor = 'document.querySelector("[data-turn-key=\\"82\\"]").getBoundingClientRect().top'
    const before = await js(anchor)
    await click('.ssmore')
    await until('document.querySelectorAll(".turnnav-mark").length===60')
    await wait(240)
    assert.ok(Math.abs((await js(anchor)) - before) < 3, 'Prepending history shifted visible turn')
    assert.equal(await js('!!document.querySelector(".ssmore")'), false)
    await click('.turnnav-mark:first-child')
    await until('document.querySelector(".turnnav-mark:first-child").classList.contains("active")')
    await click('.turnnav-mark:last-child')
    await until(
      'document.querySelector(".stream").scrollTop+document.querySelector(".stream").clientHeight>=document.querySelector(".stream").scrollHeight-1',
    )
    await until('document.querySelector(".turnnav-mark:last-child").classList.contains("active")')
    await js('document.querySelector(".turnnav-mark:last-child").focus()')
    await until('!!document.querySelector(".turnnav-preview")')
    await check('history')
    assert.ok(
      await js(
        'document.querySelector(".turnnav-preview").getBoundingClientRect().bottom <= document.querySelector(".stream").getBoundingClientRect().bottom',
      ),
    )
    assert.ok(await js('document.querySelector(".turnnav-preview").innerText.includes("60")'))
    await js('document.querySelector(".turnnav-mark:last-child").blur()')
    await js('Array.from(document.querySelectorAll(".rtabs button")).find(b=>b.textContent==="文件").click()')
    await until('!!document.querySelector(".ftname")')
    await click('.ftname')
    await until('!!document.querySelector(".op-markdown")')
    assert.equal(await js('document.querySelector(".turnnav").getBoundingClientRect().width'), 0)
    win.setSize(1440, 820)
    await check('file')
    await click('.op-focus')
    assert.equal(await js('document.querySelector(".turnnav").getBoundingClientRect().width'), 0)
    await click('.op-focus')
    await check('restored')
    fs.writeFileSync(join(dir, 'passed'), 'yes')
  }
  run().then(
    () => app.quit(),
    (error) => {
      console.error(error)
      app.exit(1)
    },
  )
}
