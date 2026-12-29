// Offline acceptance. Only the OS file picker is substituted. Answer the real isolated confirmation view.
const assert = require('node:assert/strict')
const { join } = require('node:path')
const fs = require('node:fs')
const { tmpdir } = require('node:os')
const { spawnSync } = require('node:child_process')
const { setTimeout: wait } = require('node:timers/promises')
const templates = join(__dirname, '../resources/skills/lcode-plugin-creator/templates')
const fixtures = join(__dirname, '../../../fixtures/plugin-exchange')
const media = 'recipient.png'

if (!process.versions.electron) {
  const root = fs.mkdtempSync(join(tmpdir(), 'lcode-share-'))
  const exe = process.env.PREVIEW_ELECTRON || require('./prepare-electron.cjs')()
  try {
    // In release checks this process is only the recipient. Never sign on the receiving machine.
    const receive = process.argv.includes('--receive')
    if (receive) {
      for (const name of ['studio.lcode-bundle', 'studio-upgrade.lcode-bundle', 'fingerprint.txt'])
        fs.copyFileSync(join(fixtures, name), join(root, name))
      console.log(
        'Receiving signed bundles from external author',
        fs.readFileSync(join(root, 'fingerprint.txt'), 'utf8'),
      )
    }
    fs.copyFileSync(join(__dirname, '../../../prototype/images/app_icon_white_card_1024.png'), join(root, media))
    for (const stage of receive ? ['reader', 'restart'] : ['author', 'reader', 'restart']) {
      const id = stage === 'author' ? 'creator' : 'recipient'
      const env = {
        ...process.env,
        LCODE_HOME: join(root, id),
        SHARE_ROOT: root,
        SHARE_STAGE: stage,
        NODE_ENV: 'production',
      }
      delete env.ELECTRON_RUN_AS_NODE
      delete env.VITE_DEV_SERVER_URL
      const child = spawnSync(exe, ['--user-data-dir=' + join(root, id + '-profile'), __filename], {
        env,
        stdio: 'inherit',
        windowsHide: true,
        timeout: 80000,
      })
      if (child.error) throw child.error
      assert.equal(child.status, 0, stage)
      assert.ok(fs.existsSync(join(root, stage + '.ok')))
    }
    if (receive) {
      assert.ok(!fs.existsSync(join(root, 'creator')))
      assert.ok(!fs.existsSync(join(root, 'recipient', 'plugin-identity', 'publisher.pem')))
    }
    console.log('Plugin exchange · Electron passed')
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 8 })
  }
} else {
  const { app, BrowserWindow, dialog } = require('electron')
  const root = process.env.SHARE_ROOT,
    stage = process.env.SHARE_STAGE
  assert.equal(process.env.LCODE_HOME, join(root, stage === 'author' ? 'creator' : 'recipient'))
  let file = join(root, 'studio.lcode-bundle')
  dialog.showSaveDialog = async () => ({ canceled: false, filePath: file })
  dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] })
  app.on('browser-window-created', (_, win) => {
    win.setOpacity(0)
    if (!process.env.EXCHANGE_CAPTURE) win.on('show', () => win.hide())
  })
  require('../dist/main.js')
  async function test() {
    await app.whenReady()
    while (!BrowserWindow.getAllWindows().length) await wait(100)
    const win = BrowserWindow.getAllWindows()[0],
      wc = win.webContents
    wc.setBackgroundThrottling(false)
    const js = (s) => wc.executeJavaScript(s)
    const until = async (fn) => {
      for (let i = 0; i < 150; i++) {
        if (await fn()) return
        await wait(90)
      }
      throw Error(String(fn) + '\n' + (await js('document.body.innerText.slice(-900)')))
    }
    const has = (q) => until(() => js('!!document.querySelector(' + JSON.stringify(q) + ')'))
    const wall = '[data-plugin="demo.wallpaper"]'
    const checkWall = (opacity) =>
      until(() =>
        js(`document.querySelector('.studio-wall img')?.naturalWidth > 0 &&
      document.querySelector('.studio-wall').style.opacity === "${opacity / 100}"`),
      )
    const setOpacity = async (opacity) => {
      await js(`(() => {
        const slider = document.querySelector('${wall} [data-key="opacity"]')
        slider.value = ${opacity}
        slider.dispatchEvent(new PointerEvent('pointerup', {bubbles:true}))
      })()`)
      await checkWall(opacity)
    }
    const click = async (q) => {
      await has(q)
      await js('document.querySelector(' + JSON.stringify(q) + ').click()')
    }
    const fill = (selector, value) =>
      js(`(() => {
        const field = document.querySelector(${JSON.stringify(selector)})
        Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value').set.call(field, ${JSON.stringify(value)})
        field.dispatchEvent(new Event('input', {bubbles: true}))
      })()`)
    const checkReview = async () => {
      await has('.pc-review footer .pc-primary')
      assert.equal(
        await js('document.querySelector(".pc-identity code").textContent'),
        fs.readFileSync(join(root, 'fingerprint.txt'), 'utf8').trim(),
      )
      assert.ok(
        await js(`(() => {
        const page = document.querySelector('.pc-page')
        const action = page.querySelector('.pc-review footer .pc-primary').getBoundingClientRect()
        return !page.querySelector('.pc-empty') && page.scrollWidth <= page.clientWidth + 1 &&
          action.bottom <= innerHeight + 1 && action.top >= page.getBoundingClientRect().top &&
          page.querySelectorAll('article').length === 3 &&
          page.querySelector('.pc-identity code').textContent.length === 64
      })()`),
      )
    }
    const capture = async (name) => {
      await wait(350)
      if (process.env.EXCHANGE_CAPTURE)
        fs.writeFileSync(join(process.env.EXCHANGE_CAPTURE, name + '.png'), (await wc.capturePage()).toPNG())
    }
    const api = (name, p) => js('window.lcode.plugins.' + name + '(' + JSON.stringify(p) + ')')
    const answer = async (yes) => {
      await until(() => win.contentView.children.length === 1)
      const page = win.contentView.children[0].webContents
      await until(() => page.executeJavaScript('!!document.querySelector("#update-detail")'))
      assert.equal(await page.executeJavaScript('typeof window.lcode'), 'undefined')
      assert.ok(
        (await page.executeJavaScript('document.querySelector("#update-detail").innerText')).includes('demo.wallpaper'),
      )
      const q = yes ? '.update-actions .btn.primary' : '.update-actions .btn:not(.primary)'
      await page.executeJavaScript('void setTimeout(()=>document.querySelector(' + JSON.stringify(q) + ').click(),40)')
      await until(() => !win.contentView.children.length)
      await wait(300)
    }
    await has('.shell')
    win.unmaximize()
    win.setContentSize(1360, 850)
    await click('a[href="#/plugins"]')
    await has('.pc-page')
    if (stage === 'author') {
      const selection = []
      for (const name of ['wallpaper', 'usage', 'checks']) {
        const {
          installed: { id, version },
        } = await api('install', { path: join(templates, 'studio-' + name) })
        selection.push({ id, version })
      }
      await until(() => js('document.querySelectorAll(".pc-card").length===3'))
      await click('.pc-card footer button')
      await has('form.pc-review')
      for (let i = 0; i < 2; i++) await click('.pc-card input:not(:checked)')
      await until(() => js('document.querySelectorAll("form.pc-review code").length===3'))
      await fill('form.pc-review label:nth-of-type(1) input', '开发工作台')
      await fill('form.pc-review label:nth-of-type(2) input', 'Studio')
      await fill('form.pc-review textarea', '动态壁纸、用量统计和项目检查')
      await capture('pc-export')
      await click('form.pc-review .pc-primary')
      await until(() => js('document.querySelector(".pc-status")?.innerText.includes("studio.lcode-bundle")'))
      const fingerprint = (await js('document.querySelector(".pc-status").innerText')).split(' ').at(-1)
      assert.match(fingerprint, /^[0-9a-f]{64}$/)
      fs.writeFileSync(join(root, 'fingerprint.txt'), fingerprint)
      const folder = join(root, 'wallpaper-upgrade')
      fs.cpSync(join(templates, 'studio-wallpaper'), folder, { recursive: true })
      const manifest = join(folder, 'lcode.json')
      const next = JSON.parse(fs.readFileSync(manifest, 'utf8'))
      next.version = '1.1.0'
      next.contributes.studio.grants.push('notify')
      fs.writeFileSync(manifest, JSON.stringify(next))
      const { installed } = await api('install', { path: folder })
      selection[0] = { id: installed.id, version: installed.version }
      file = join(root, 'studio-upgrade.lcode-bundle')
      await api('exchange', {
        op: 'export',
        selection,
        meta: { name: '开发工作台', description: '升级动态壁纸', publisher: 'Studio' },
      })
      if (process.env.EXCHANGE_FIXTURES) {
        fs.mkdirSync(process.env.EXCHANGE_FIXTURES, { recursive: true })
        for (const name of ['studio.lcode-bundle', 'studio-upgrade.lcode-bundle'])
          fs.copyFileSync(join(root, name), join(process.env.EXCHANGE_FIXTURES, name), fs.constants.COPYFILE_EXCL)
        fs.writeFileSync(join(process.env.EXCHANGE_FIXTURES, 'fingerprint.txt'), fingerprint, {
          flag: 'wx',
        })
      }
    } else if (stage === 'reader') {
      await has('.pc-empty')
      for (const yes of [false, true]) {
        await click('.pc-top .pc-primary')
        await checkReview()
        if (!yes) await capture('pc-review')
        assert.equal((await api('catalog')).groups.length, 0)
        await click('.pc-review footer .pc-primary')
        await answer(yes)
        if (!yes) assert.equal((await api('catalog')).items.length, 0)
      }
      await has('.pc-card details')
      assert.equal((await api('catalog')).items.filter((i) => i.active).length, 3)
      await has('[data-plugin="demo.usage"]')
      file = join(root, media)
      await click(wall + ' [data-key="wall"]')
      await checkWall(35)
      await setOpacity(62)
      console.log('Publisher verified. Cancel left no records. Three plugins active, recipient media applied at 62%.')
      const search = (text) => fill('.pc-tools input', text)
      await search('unmatched')
      await has('.pc-empty')
      await search('动态壁纸')
      await has('.pc-card')
      await search('')
      await click('.pc-card summary')
      await capture('pc-installed')
      win.setContentSize(935, 700)
      await wait(250)
      assert.ok(
        await js('document.querySelector(".pc-page").scrollWidth<=document.querySelector(".pc-page").clientWidth+1'),
      )
      file = join(root, 'studio-upgrade.lcode-bundle')
      await click('.pc-top .pc-primary')
      await checkReview()
      assert.ok(
        await js(`(() => {
        const item = document.querySelector('.pc-review article li')
        return item.innerText.includes('发送通知') &&
          item.getBoundingClientRect().bottom <= document.querySelector('.pc-review footer').getBoundingClientRect().top
      })()`),
      )
      assert.ok(await js('document.querySelector(".pc-changes").innerText.includes("新增 1 项")'))
      await capture('pc-upgrade')
      await click('.pc-review footer .pc-primary')
      await answer(true)
      await until(async () =>
        (await api('catalog')).items.some((i) => i.active && i.id === 'demo.wallpaper' && i.version === '1.1.0'),
      )
      await checkWall(62)
      await setOpacity(48)
      console.log('Upgrade to 1.1.0 passed. New notification grant shown, media and opacity retained.')
      await has('.pc-card details')
      if (!(await js('document.querySelector(".pc-card details").open'))) await click('.pc-card summary')
      await click('.pc-component button')
      await has('.pc-settings .ext-panel [data-plugin="demo.checks"]')
      await capture('pc-settings')
      await click('.pc-setting-nav button:nth-child(2)')
      await has('.bplug-grid')
      await click('.pc-setting-nav button:nth-child(3)')
      await has('.bundle-toggle')
    } else {
      const original = JSON.parse(fs.readFileSync(file, 'utf8')).data.members.find(
        (m) => m.manifest.id === 'demo.wallpaper',
      ).manifest.version
      assert.notEqual(original, '1.1.0')
      await has('.pc-card details')
      assert.equal((await api('catalog')).items.filter((i) => i.active).length, 3)
      await checkWall(48)
      await click('.pc-card footer button:nth-child(2)')
      await click('.pc-review footer .pc-primary')
      await answer(true)
      await until(async () =>
        (await api('catalog')).items.some((i) => i.active && i.id === 'demo.wallpaper' && i.version === original),
      )
      await checkWall(62)
      await click('.pc-remove')
      await click('.pc-review .pc-danger')
      await answer(true)
      await has('.pc-empty')
      assert.equal((await api('catalog')).items.length, 0)
      await until(() =>
        js('!document.querySelector(\'.studio-wall, [data-plugin="demo.wallpaper"], [data-plugin="demo.usage"]\')'),
      )
      assert.ok(
        fs
          .readFileSync(join(root, media))
          .equals(fs.readFileSync(join(__dirname, '../../../prototype/images/app_icon_white_card_1024.png'))),
      )
      console.log('Restart at 48%, rollback to 62%, uninstall and original media integrity passed.')
    }
    fs.writeFileSync(join(root, stage + '.ok'), 'ok')
  }
  test().then(
    () => app.exit(0),
    (e) => {
      console.error(e)
      app.exit(1)
    },
  )
}
