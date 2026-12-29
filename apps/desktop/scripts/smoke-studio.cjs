// 在临时用户目录启动真实 Electron 两次，模型响应由本地服务提供，原生文件选择和授权对话框由脚本代答。
const assert = require('node:assert/strict')
const { join, resolve } = require('node:path')
const fs = require('node:fs')
const { tmpdir } = require('node:os')
const { spawn, spawnSync } = require('node:child_process')
const { setTimeout: wait } = require('node:timers/promises')
const templates = join(__dirname, '../resources/skills/lcode-plugin-creator/templates')
const repo = resolve(__dirname, '../../..')
const port = 19238

if (!process.versions.electron) {
  const root = fs.mkdtempSync(join(tmpdir(), 'lcode-studio-e2e-'))
  const env = { ...process.env, LCODE_HOME: join(root, 'home'), STUDIO_TEST_ROOT: root, NODE_ENV: 'production' }
  delete env.ELECTRON_RUN_AS_NODE
  delete env.VITE_DEV_SERVER_URL
  const server = spawn(process.execPath, [join(__dirname, 'fake-model-server.mjs')], {
    windowsHide: true, env: { ...env, FAKE_PORT: String(port), FAKE_MODE: 'text' },
  })
  const electron = require('./prepare-electron.cjs')()
  try {
    for (const stage of ['first', 'restart']) {
      const child = spawnSync(electron, ['--user-data-dir=' + join(root, 'profile'), __filename], {
        env: { ...env, STUDIO_STAGE: stage }, windowsHide: true, timeout: 125000, stdio: 'inherit',
      })
      if (child.error) throw child.error
      assert.equal(child.status, 0)
      assert.ok(fs.existsSync(join(root, stage + '.ok')))
    }
    console.log('SDK 2 · Electron smoke passed')
    // Electron 在 Windows 仍有短暂存活的 GPU / Crashpad 子进程。
    if (process.platform === 'win32') setTimeout(() => {}, 2500)
  } finally {
    server.kill()
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 6 })
  }
} else {
  const { app, BrowserWindow, dialog } = require('electron')
  const root = process.env.STUDIO_TEST_ROOT
  assert.equal(process.env.LCODE_HOME, join(root, 'home'))
  const stage = process.env.STUDIO_STAGE
  const project = join(root, 'fixture')
  let accept = true
  const approvals = []
  dialog.showMessageBox = async opts => {
    assert.ok(['启用插件', '插件请求授权'].includes(opts.title), opts.message)
    if (opts.title === '插件请求授权') approvals.push(opts.detail)
    return { response: accept ? 1 : 0 }
  }
  const imagePath = join(repo, 'prototype/images/app_icon_white_card_1024.png')
  let mediaPath = imagePath
  dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [mediaPath] })
  app.on('browser-window-created', (_, w) => {
    w.setOpacity(0)
    if (!process.env.STUDIO_CAPTURE) w.on('show', () => w.hide())
  })
  require('../dist/main.js')
  async function smoke() {
    await app.whenReady()
    while (!BrowserWindow.getAllWindows().length) await wait(100)
    const wc = BrowserWindow.getAllWindows()[0].webContents
    wc.setBackgroundThrottling(false)
    wc.on('preload-error', (_e, _path, error) => console.error(error))
    wc.on('console-message', (_e, level, message) => { if (level >= 2) console.log(message.slice(0, 240)) })
    const js = code => wc.executeJavaScript(code)
    async function until(code, timeout = 17000) {
      const start = Date.now()
      while (!(await js(code))) {
        if (Date.now() - start > timeout) {
          console.log(await js('document.body.innerText.slice(-1000)'))
          throw Error('未满足 ' + code)
        }
        await wait(180)
      }
    }
    const api = (name, params) => js('window.lcode.' + name + '(' + JSON.stringify(params) + ')')
    const select = query => 'document.querySelector(' + JSON.stringify(query) + ')'
    const click = async q => { await until(select(q) + ' != null'); await js(select(q) + '.click()') }
    const wall = '[data-plugin="demo.wallpaper"]'
    const fee = '[data-plugin="demo.usage"]'
    const check = '[data-plugin="demo.checks"]'
    const ref = id => ({ id: 'demo.' + id, version: require(join(templates, 'studio-' + id, 'lcode.json')).version })
    await until('!!window.lcode?.studio && !!document.querySelector(".shell")')
    const services = ['git', 'project', 'github', 'gitlab', 'release']
    const release = '[data-plugin="demo.release"]'
    if (stage === 'first') {
      for (const id of ['wallpaper', 'usage', 'checks', ...services]) {
        await api('plugins.install', { path: join(templates, 'studio-' + id) })
      }
      assert.deepEqual(await api('plugins.disabledList'), [])
      await api('plugins.disabledSet', { disabled: ['lsp-provider'] })
      assert.deepEqual(await api('plugins.disabledList'), ['lsp-provider'])
      await click('.acct button[title*="Ctrl"]')
      await until('!!document.querySelector(".settings-group button")')
      await js('Array.from(document.querySelectorAll(".settings-group button")).find(b => b.innerText.trim() === "插件").click()')
      for (const id of ['wallpaper', 'usage', 'checks']) {
        const prefix = '[data-extension="demo.' + id + '@' + ref(id).version + '"] '
        await click(prefix + '[aria-label="预览插件"]')
        await until(select(prefix + '.studio-preview [data-slot="settings.section"]') + ' != null')
        assert.equal(await js(select(prefix + '.studio-preview :is(button,input,select):enabled') + ' === null'), true)
        await click(prefix + '[aria-label="启动插件"]')
        await until(select(prefix + '.studio-panel[data-slot="settings.section"] :is(button,input,select):enabled') + ' != null')
        console.log('安装、设置页预览、确认启用', id)
      }
      for (const id of services) {
        const prefix = '[data-extension="demo.' + id + '@' + ref(id).version + '"] '
        await click(prefix + '[aria-label="启动插件"]:enabled')
        await until(select(prefix + '[aria-label="停用插件"]:enabled') + ' != null')
      }
      await click('[data-extension="demo.release@' + ref('release').version + '"] [aria-label="打开设置面板"]')
      await until(select(release) + '?.innerText.includes("多个提供方")')
      const picker = select(release + ' option[value="demo.gitlab"]') + '.parentNode'
      await js('(()=>{ const s=' + picker + '; s.value="demo.gitlab"; s.dispatchEvent(new Event("change",{bubbles:true})) })()')
      await until('(' + picker + ').value === "demo.gitlab" && !' + select(release) + '.innerText.includes("多个提供方")')
      console.log('设置页识别多个服务提供方，已选择 GitLab')
      await click('.setclose')
      await until('!document.querySelector(".setclose")')
      await click(wall + ' [data-key="wall"]')
      await until('document.querySelector(".studio-wall img")?.naturalWidth > 0')
      const video = await js(`(async () => {
        const c = document.createElement('canvas')
        c.width = c.height = 32
        const ctx = c.getContext('2d'), stream = c.captureStream(12)
        const rec = new MediaRecorder(stream, { mimeType: 'video/webm;codecs=vp8' }), chunks = []
        rec.ondataavailable = e => chunks.push(e.data)
        const end = new Promise(resolve => rec.onstop = resolve)
        rec.start()
        for (const color of ['red', 'blue', 'green', 'yellow']) {
          ctx.fillStyle = color
          ctx.fillRect(0, 0, 32, 32)
          await new Promise(resolve => setTimeout(resolve, 140))
        }
        rec.stop()
        await end
        stream.getTracks().forEach(t => t.stop())
        return Array.from(new Uint8Array(await new Blob(chunks).arrayBuffer()))
      })()`)
      mediaPath = join(root, 'video.webm')
      fs.writeFileSync(mediaPath, Buffer.from(video))
      await click(wall + ' [data-key="wall"]')
      await until('document.querySelector(".studio-wall video")?.videoWidth === 32')
      mediaPath = imagePath
      await click(wall + ' [data-key="wall"]')
      await until('document.querySelector(".studio-wall img")?.naturalWidth > 0')
      await api('studio.request', { op: 'change', ...ref('wallpaper'), slot: 'settings.section', key: 'blur', value: 7 })
      await js('(()=>{const x=' + select(wall + ' [data-key="opacity"]') + '; x.value=62; x.dispatchEvent(new PointerEvent("pointerup",{bubbles:true}))})()')
      await until('document.querySelector(".studio-wall")?.style.opacity === "0.62"')
      await click(wall + ' [data-key="enabled"]')
      await until('!document.querySelector(".studio-wall")')
      await click(wall + ' [data-key="enabled"]')
      await until('!!document.querySelector(".studio-wall")')
      await until('document.querySelector(".studio-wall")?.style.filter === "blur(7px)"')
      const upgrade = join(root, 'wallpaper-next')
      fs.cpSync(join(templates, 'studio-wallpaper'), upgrade, { recursive: true })
      const manifestPath = join(upgrade, 'lcode.json')
      const newer = { ...ref('wallpaper'), version: '1.1.0' }
      fs.writeFileSync(manifestPath, JSON.stringify({ ...JSON.parse(fs.readFileSync(manifestPath)), ...newer }))
      await api('plugins.install', { path: upgrade })
      await api('plugins.activate', newer)
      await until(select(wall) + '?.innerText.includes("1.1.0")')
      await until('document.querySelector(".studio-wall")?.style.opacity === "0.62"')
      await api('plugins.activate', ref('wallpaper'))
      await until(select(wall) + '?.innerText.includes("' + ref('wallpaper').version + '")')
      await api('plugins.uninstall', newer)
      console.log('图片、WebM 解码、透明度、模糊、关闭和恢复、升级与回退通过')
      const set = (key, value) => api('studio.request', { op: 'change', ...ref('usage'), slot: 'settings.section', key, value })
      await set('prices', '{"*":[20,0.04,80]}')
      await set('budget', 0.0001)
      console.log('费用设置已保存')
      await api('model.save', { label: 'studio', model: 'deepseek-flash', base_url: 'http://127.0.0.1:' + port, api_key: 'sk-smoke-test' })
      fs.mkdirSync(project)
      fs.writeFileSync(join(project, 'sample.test.cjs'), 'require("node:assert/strict").equal(2,3,"fixture-fail")')
      fs.writeFileSync(join(project, 'value.ts'), 'const value: number = 3')
      const compiler = require.resolve('typescript/bin/tsc', { paths: [repo] })
      fs.writeFileSync(join(project, 'package.json'), JSON.stringify({ scripts: { typecheck: 'node "' + compiler + '" --skipLibCheck --noEmit value.ts' } }))
      const { session_id } = await api('session.create', { cwd: project, title: 'Studio' })
      await api('workspaceTrust.set', { session_id, workspace: project, trusted: true })
      await api('permissions.set', { preset: '完全访问' })
      await js('location.hash = ' + JSON.stringify('#/sessions/' + session_id))
      await until(select(check) + ' != null')
      console.log('项目会话已就绪')
      await api('agent.send', { session_id, text: '你好' })
      await until(select(fee) + '?.innerText.includes("已达到每日费用提醒阈值")')
      console.log('已检测到阈值提醒')
      if (process.env.STUDIO_CAPTURE) {
        const screenshot = await Promise.race([wc.capturePage(), wait(4000)])
        if (screenshot) fs.writeFileSync(join(repo, 'out/studio-session.png'), screenshot.toPNG())
      }
      const summary = await js(select(fee) + '.innerText')
      assert.match(summary, /custom-studio\/deepseek-flash/)
      assert.match(summary, /10 tok · ¥0\.0005/)
      console.log('用量与费用', summary)
      const run = () => click(check + ' [data-action="run"]')
      accept = false
      await run()
      await until(select(check) + '?.innerText.includes("拒绝")')
      assert.equal(approvals.length, 1)
      accept = true
      await run()
      await until(select(check) + '?.innerText.includes("fixture-fail")')
      assert.equal(approvals.length, 2)
      assert.ok(approvals.every(x => x.includes('node --test')))
      fs.writeFileSync(join(project, 'sample.test.cjs'), 'require("node:assert/strict").equal(2,2)')
      await run()
      await until(select(check) + '?.innerText.includes("pnpm run typecheck 通过")', 60000)
      assert.equal(approvals.length, 4)
      assert.ok(approvals[2].includes('node --test'))
      assert.ok(approvals[3].includes('pnpm run typecheck'))
      console.log('项目检查 · 拒绝、真实失败、修复后测试与类型检查通过')
      assert.equal(spawnSync('git', ['init', '-q'], { cwd: project, windowsHide: true }).status, 0)
      await click(release + ' [data-action="draft"]')
      await until(select(release) + '?.innerText.includes("GitLab · 本地草稿")')
      const draft = await js(select(release) + '.innerText')
      assert.match(draft, /sample.test.cjs/)
      assert.match(draft, /测试通过/)
      console.log('真实项目变更、项目检查和平台服务组合通过')
    } else {
      await until('document.querySelector(".studio-wall img")?.naturalWidth > 0 && document.querySelector(".studio-wall").style.opacity === "0.62"')
      await until(select(fee) + '?.innerText.includes("已达到每日费用提醒阈值")')
      await until('document.querySelector(".studio-wall")?.style.filter === "blur(7px)"')
      assert.deepEqual(await api('plugins.disabledList'), ['lsp-provider'])
      assert.equal((await api('runtime.composition')).entries.some(item => item.id === 'lsp-provider'), false)
      const installed = ['wallpaper', 'checks', 'usage', ...services]
      assert.deepEqual((await api('plugins.list')).filter(p => p.active).map(p => p.id).sort(), installed.map(id => ref(id).id).sort())
      const info = (await api('studio.request', { op: 'list' })).find(row => row.id === ref('release').id)
      assert.equal(info.services.requires.find(d => d.key === 'hosting.release/draft').provider, 'demo.gitlab')
      for (const id of installed) await api('plugins.deactivate', ref(id))
      await until('!document.querySelector(".studio-wall, [data-plugin]")')
      assert.equal((await api('studio.request', { op: 'list' })).length, 0)
      for (const id of installed) {
        await api('plugins.uninstall', ref(id))
        assert.equal(fs.existsSync(join(root, 'home', 'plugin-data', ref(id).id, ref(id).version + '.json')), false)
      }
      assert.equal(fs.existsSync(imagePath), true)
      console.log('重启后状态持久化、插件停用与卸载通过')
    }
    fs.writeFileSync(join(root, stage + '.ok'), '')
  }
  smoke().then(() => app.exit(0), error => { console.error(error); app.exit(1) })
}
