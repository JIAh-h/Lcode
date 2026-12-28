// Desktop integration with a loopback tool replay. Does not load the user's home or contact a model.
// Run after the desktop build, passing the existing pelican-bicycle.html as a read-only fixture.
const fs = require('node:fs')
const { join, resolve } = require('node:path')
const { tmpdir } = require('node:os')
const { spawnSync } = require('node:child_process')
const { createServer } = require('node:http')
const { once } = require('node:events')
const { setTimeout: wait } = require('node:timers/promises')
const assert = require('node:assert/strict')

if (!process.versions.electron) {
  const fixture = resolve(process.argv[2] ?? join(__dirname, '../../../out/pelican-bicycle.html'))
  const original = fs.readFileSync(fixture, 'utf8')
  assert.ok(original.includes('id="frontWheel"') && original.includes('id="toggle"'))
  const dir = fs.mkdtempSync(join(tmpdir(), 'lcode-outputs-'))
  const env = { ...process.env, NODE_ENV: 'production', LCODE_HOME: join(dir, 'home'), OUTPUT_ROOT: dir }
  delete env.ELECTRON_RUN_AS_NODE
  delete env.VITE_DEV_SERVER_URL
  fs.writeFileSync(join(dir, 'input.html'), original)
  try {
    const result = spawnSync(
      process.env.PREVIEW_ELECTRON || require('./prepare-electron.cjs')(),
      ['--user-data-dir=' + join(dir, 'profile'), __filename],
      { env, windowsHide: true, stdio: 'inherit', timeout: 90000 },
    )
    if (result.error) throw result.error
    assert.equal(result.status, 0)
    assert.equal(fs.readFileSync(fixture, 'utf8'), original)
    assert.ok(fs.existsSync(join(dir, 'passed')))
  } finally {
    setTimeout(() => {}, 2400)
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 12, retryDelay: 200 })
  }
} else {
  const { app, BrowserWindow, webContents, dialog } = require('electron')
  const dir = process.env.OUTPUT_ROOT
  assert.equal(process.env.LCODE_HOME, join(dir, 'home'))
  const project = join(dir, 'project')
  fs.mkdirSync(join(project, 'out'), { recursive: true })
  fs.writeFileSync(join(project, 'README.md'), '# Lcode')
  const path = 'out/pelican-bicycle.html'
  const content = fs.readFileSync(join(dir, 'input.html'), 'utf8')
  app.disableHardwareAcceleration()
  app.on('browser-window-created', (_, w) => w.setOpacity(0))
  // The smoke window is invisible. Windows may otherwise pause requestAnimationFrame
  // in the child view even while the host is rendering. Only affect this test process.
  app.on('web-contents-created', (_, contents) => contents.setBackgroundThrottling(false))
  require('../dist/main.js')
  async function run() {
    let requests = 0
    let releaseTurn
    const opened = new Promise((resolve) => {
      releaseTurn = resolve
    })
    const server = createServer((req, res) => {
      req.resume()
      req.on('end', async () => {
        if (req.url.includes('/models')) return res.end(JSON.stringify({ data: [{ id: 'deepseek-flash' }] }))
        const index = requests++
        if (!index) await opened
        const actions = [
          ['write', { path, content }],
          ['edit', { path, old: 't * 2.4', new: 't * 1.2' }],
          ['edit', { path, old: 't * 1.2', new: 't * 0.9' }],
        ]
        const action = index % 2 === 0 && actions[index / 2]
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        const send = (delta, finish_reason = null) =>
          res.write(
            'data: ' +
              JSON.stringify({
                choices: [{ delta, finish_reason }],
                usage: finish_reason ? { prompt_tokens: 1, completion_tokens: 1 } : null,
              }) +
              '\n\n',
          )
        if (action)
          send({
            tool_calls: [
              { index: 0, id: 'call_' + index, function: { name: action[0], arguments: JSON.stringify(action[1]) } },
            ],
          })
        else send({ content: '[pelican-bicycle.html](out/pelican-bicycle.html)' })
        send({}, action ? 'tool_calls' : 'stop')
        res.end('data: [DONE]\n\n')
      })
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    await app.whenReady()
    while (!BrowserWindow.getAllWindows().length) await wait(80)
    const win = BrowserWindow.getAllWindows()[0]
    const wc = win.webContents
    const js = (code) => wc.executeJavaScript(code)
    const api = (method, args) => js('window.lcode.' + method + '(' + JSON.stringify(args) + ')')
    const live = () => webContents.getAllWebContents().filter((w) => w.getURL().startsWith('lcode-preview:'))
    async function until(check) {
      for (let i = 0; i < 165; i++) {
        if (await (typeof check === 'string' ? js(check) : check())) return
        await wait(80)
      }
      throw Error(String(check) + ' ' + (await js('document.body.innerText.slice(-600)')))
    }
    const click = (selector) => js('document.querySelector(' + JSON.stringify(selector) + ').click()')
    const captures = []
    const capture = async (name) => {
      const save = (suffix, png) => {
        if (!process.env.PREVIEW_CAPTURE) return
        const dest = join(__dirname, '../../../out/preview-work')
        fs.mkdirSync(dest, { recursive: true })
        fs.writeFileSync(join(dest, name + suffix + '.png'), png.toPNG())
      }
      if (!live()[0]) {
        save('', await win.capturePage())
        captures.push({ name })
        return
      }
      const page = live()[0]
      const attached = () => win.contentView.children.find((v) => v.children.some((ch) => ch.webContents === page))
      await until(() => attached()?.getBounds().width > 200 && attached().getBounds().height > 100)
      await until(async () => {
        const png = await page.capturePage()
        if (png.isEmpty()) return false
        save('-page', png)
        return true
      })
      // BrowserWindow.capturePage only captures the host renderer. Record the
      // other surface's actual position for the optional two-layer report.
      const clip = attached()
      const bounds = clip.getBounds()
      const view = clip.children.find((child) => child.webContents === page).getBounds()
      const { width, height } = win.getContentBounds()
      assert.ok(bounds.y >= 38 && bounds.y + bounds.height <= height)
      assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= width)
      save('', await win.capturePage())
      captures.push({ name, bounds, view, width, height })
    }
    await until('!!window.lcode?.session && !!document.querySelector(".shell")')
    await api('model.save', {
      label: 'offline-output',
      model: 'deepseek-flash',
      base_url: 'http://127.0.0.1:' + server.address().port,
      api_key: 'sk-smoke-test',
    })
    const { session_id } = await api('session.create', { cwd: project, title: '鹈鹕骑自行车' })
    await api('workspaceTrust.set', { session_id, workspace: project, trusted: true })
    await api('permissions.set', { preset: '完全访问' })
    const send = (text) => api('agent.send', { session_id, text })
    // Like Home, send before navigating. Write only after the snapshot has arrived.
    await send('生成一个 HTML，里面用 SVG 绘制鹈鹕骑自行车的 2D 动画，文件存放在“out”里')
    await js('location.hash=' + JSON.stringify('#/sessions/' + session_id))
    await until('!!document.querySelector(".workspace .wsrow") && document.body.innerText.includes("2D 动画")')
    releaseTurn()
    await until('!!document.querySelector(".op-inline .op-live")')
    await until(() => live().length === 1)
    const original = live()[0]
    const wheel = () => original.executeJavaScript('document.getElementById("frontWheel")?.getAttribute("transform")')
    const toggle = () => original.executeJavaScript('document.getElementById("toggle").click()')
    await until(wheel)
    // The test window is fully transparent. Ask Chromium to paint a frame before sampling.
    await capture('inline')
    await until(() => original.executeJavaScript('innerWidth > 200 && innerHeight > 100 && !document.hidden'))
    assert.equal(
      await original.executeJavaScript('typeof window.lcode + typeof require + typeof process'),
      'undefinedundefinedundefined',
    )
    if ((await original.executeJavaScript('document.getElementById("toggle").textContent')) === '播放') await toggle()
    const start = await wheel()
    await until(async () => start !== (await wheel()))
    await toggle()
    const stopped = await wheel()
    await wait(280)
    assert.equal(stopped, await wheel())
    await original.executeJavaScript('window.dispatchEvent(new KeyboardEvent("keydown", {code:"Space"}))')
    await until(async () => stopped !== (await wheel()))
    const attached = () => win.contentView.children.some((v) => v.children.some((ch) => ch.webContents === original))
    await js('document.body.appendChild(document.createElement("div")).setAttribute("role","dialog")')
    await until(() => !attached())
    await js('document.body.lastElementChild.remove()')
    await until(attached)
    const localURL = 'http://127.0.0.1:' + server.address().port + '/blocked'
    assert.equal(
      await original.executeJavaScript('fetch(' + JSON.stringify(localURL) + ').then(()=>true,()=>false)'),
      false,
    )
    assert.equal(await original.executeJavaScript('window.open("about:blank") === null'), true)
    assert.equal(requests, 2)
    console.log('Inline HTML, wheel, pause, resume, isolated globals OK')
    await send('骑慢一点，速度减半')
    await until(
      async () =>
        live().length === 1 &&
        live()[0] !== original &&
        (await live()[0].executeJavaScript('document.documentElement?.outerHTML.includes("t * 1.2")')),
    )
    assert.equal(await js('document.querySelectorAll(".op-inline").length'), 1)
    console.log('Inline edit refreshed with new script OK')
    await click('.op-expand')
    await until('!!document.querySelector(".op-panel .op-live")')
    await until(() => live().length === 1)
    await click('.op-tabs > button')
    await until('Array.from(document.querySelectorAll(".ftname")).some(x=>x.textContent==="README.md")')
    await js('Array.from(document.querySelectorAll(".ftname")).find(x=>x.textContent==="README.md").click()')
    await until('document.querySelector(".op-panel .md h2")?.textContent==="Lcode"')
    assert.equal(await js('document.querySelectorAll(".op-tab").length'), 2)
    await click('.op-tab .op-name')
    await until(() => live().length === 1)
    await wait(450)
    await capture('tabs')
    await send('再修改动画速度')
    await until(
      async () =>
        live().length === 1 &&
        (await live()[0].executeJavaScript('document.documentElement?.outerHTML.includes("t * 0.9")')),
    )
    assert.equal(await js('document.querySelectorAll(".op-tab").length'), 2)
    await click('.op-switch button:last-child')
    await until('document.querySelector(".op-code")?.textContent.includes("t * 0.9")')
    await until(() => live().length === 0)
    await js(`const search=document.querySelector('.op-search input')
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(search,'frontWheel')
      search.dispatchEvent(new Event('input',{bubbles:true}))`)
    await until('document.querySelector(".op-code mark.on")?.textContent==="frontWheel"')
    await js('document.querySelector(".op-code").scrollTop=430')
    await wait(120)
    await click('.op-tab:last-child .op-name')
    await until('!!document.querySelector(".op-markdown")')
    await click('.op-tab:first-child .op-name')
    await until('document.querySelector(".op-code")?.scrollTop > 400')
    win.setSize(960, 660)
    await wait(460)
    await capture('source')
    await click('.op-tab.on button:last-child')
    await until('document.querySelectorAll(".op-tab").length===1 && !!document.querySelector(".op-markdown")')
    await click('.op-tab.on button:last-child')
    await until('!document.querySelector(".op-panel")')
    assert.equal(requests, 6)
    await js('location.reload()')
    await until('document.querySelectorAll(".editfiles-row").length>=1')
    await wait(550)
    assert.equal(live().length, 0)
    assert.equal(await js('document.querySelectorAll(".op-inline").length'), 0)
    assert.equal(requests, 6)
    await click('.editfiles-row .op-link')
    await until(() => live().length === 1)
    await api('workspaceTrust.set', { session_id, workspace: project, trusted: false })
    await until(() => live().length === 0)
    await until('!!document.querySelector(".op-warning")')
    await click('.op-tab.on button:last-child')
    await until('!document.querySelector(".op-panel")')
    console.log('Two tabs, same-tab refresh, source, close, no replay and no extra requests OK')
    // Stub the native chooser only. The UI, main process grants and readers are real.
    const svg = join(dir, 'shape.svg')
    fs.writeFileSync(
      svg,
      '<svg xmlns="http://www.w3.org/2000/svg" width="48" height="24"><rect width="48" height="24"/></svg>',
    )
    const config = join(project, 'info.json')
    fs.writeFileSync(config, '{"value":42}')
    const chooser = dialog.showOpenDialog
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [config, config, svg] })
    await click('.ticon[title="打开文件"]')
    await until('document.querySelector(".op-image img")?.naturalWidth===48')
    dialog.showOpenDialog = chooser
    assert.equal(await js('document.querySelectorAll(".op-tab").length'), 2)
    await click('.op-tools [aria-label="放大"]')
    await until('document.querySelector(".op-image img").style.width==="125%"')
    await click('.op-tab .op-name')
    await until('document.querySelector(".op-code")?.textContent.includes("42")')
    assert.equal(
      await js('document.querySelector(".op-panel").clientWidth >= document.querySelector(".wsrow").clientWidth - 2'),
      true,
    )
    await click('.op-bottom button')
    await until('!document.querySelector(".op-panel")')
    assert.equal(requests, 6)
    await api('workspaceTrust.set', { session_id, workspace: project, trusted: false })
    await click('.editfiles-row .op-link')
    await until('document.querySelector(".op-panel .op-warning") && !!document.querySelector(".op-code")')
    assert.equal(live().length, 0)
    assert.equal(requests, 6)
    console.log('File picker, duplicate, SVG, zoom, JSON, narrow view, draft, untrusted HTML source only OK')
    if (process.env.PREVIEW_CAPTURE) {
      const labels = { inline: '会话内自动预览', tabs: '展开后切换文件', source: '窄窗口查看源码' }
      const pages = captures.map(({ name, bounds: b, view: v, width, height }) => {
        const overlay = !b
          ? ''
          : `<div style="left:${(100 * b.x) / width}%;top:${(100 * b.y) / height}%;width:${(100 * b.width) / width}%;height:${(100 * b.height) / height}%">
          <img alt="鹈鹕动画画面" src="${name}-page.png" style="position:absolute;top:${(100 * v.y) / b.height}%;height:${(100 * v.height) / b.height}%"></div>`
        return `<h2>${labels[name]}</h2><figure><img alt="${labels[name]}" src="${name}.png">${overlay}</figure>`
      })
      fs.writeFileSync(
        join(__dirname, '../../../out/preview-work/index.html'),
        `<!doctype html>
        <html lang="zh-CN"><meta charset="utf-8"><title>Lcode · 文件预览实测</title>
        <style>body{max-width:1200px;margin:32px auto;padding:0 4%;background:#f6f7fa;color:#252937;font:15px system-ui}
        h2{margin-top:36px;font-size:18px}figure{position:relative;margin:0;border-radius:12px;box-shadow:0 5px 24px #20315618}
        div{position:absolute;overflow:hidden}img{width:100%;display:block}figure>img{border-radius:12px}</style>
        <h1>Lcode · 文件预览实测</h1><p>Windows 桌面开发构建 · 离线回放。静态截图按实际窗口坐标展示会话和网页两个图层。</p>
        ${pages.join('')}</html>`,
      )
    }
    server.close()
    fs.writeFileSync(join(dir, 'passed'), 'yes')
  }
  run().then(
    () => app.quit(),
    (e) => {
      console.error(e)
      app.exit(1)
    },
  )
}
