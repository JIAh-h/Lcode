// 在隔离的 LCODE_HOME 验证实际 UI、授权窗口和重启。不连接模型，不改系统启动项。
const fs = require('node:fs')
const { join } = require('node:path')
const { tmpdir } = require('node:os')
const { spawnSync } = require('node:child_process')
const assert = require('node:assert/strict')
const { setTimeout: wait } = require('node:timers/promises')

if (!process.versions.electron) {
  const root = fs.mkdtempSync(join(tmpdir(),'lcode-auto-ui-'))
  const env = { ...process.env, NODE_ENV:'production', LCODE_HOME:join(root,'home'), AUTO_UI_DIR:root }
  delete env.ELECTRON_RUN_AS_NODE
  delete env.VITE_DEV_SERVER_URL
  const electron = require('./prepare-electron.cjs')()
  try {
    fs.mkdirSync(join(root,'project'))
    for (const stage of ['first','restart']) {
      const child = spawnSync(electron, ['--user-data-dir=' + join(root,'profile'),__filename, ...(stage === 'restart' ? ['--automation-tray'] : [])], {
        env:{...env,AUTO_UI_STAGE:stage},windowsHide:true,stdio:'inherit',timeout:75000,
      })
      if (child.error) throw child.error
      assert.equal(child.status,0)
      assert.ok(fs.existsSync(join(root,stage + '.ok')))
    }
    console.log('Automation Electron smoke passed')
    if (process.platform === 'win32') setTimeout(()=>{},2500)
  } finally { fs.rmSync(root,{force:true,recursive:true,maxRetries:8}) }
} else {
  const { app, BrowserWindow } = require('electron')
  const root = process.env.AUTO_UI_DIR
  const stage = process.env.AUTO_UI_STAGE
  assert.equal(process.env.LCODE_HOME,join(root,'home'))
  app.on('browser-window-created',(_,win)=>{
    win.setOpacity(0)
    win.on('show',()=>win.hide())
  })
  require('../dist/main.js')
  async function check() {
    await app.whenReady()
    while (!BrowserWindow.getAllWindows().length) await wait(100)
    const win = BrowserWindow.getAllWindows()[0]
    const wc = win.webContents
    wc.setBackgroundThrottling(false)
    const js = code=>wc.executeJavaScript(code)
    const until = async fn=>{
      for(let i=0;i<125;i++) {
        if(await fn()) return
        await wait(100)
      }
      throw Error(String(fn)+'\n'+await js('document.body.innerText.slice(-800)'))
    }
    const api=req=>js('window.lcode.automation('+JSON.stringify(req)+')')
    const state=()=>api({op:'list'})
    const click=q=>js('document.querySelector('+JSON.stringify(q)+').click()')
    const answer=async (yes,expected='project')=>{
      await until(()=>win.contentView.children.length===1)
      const page=win.contentView.children[0].webContents
      assert.equal(await page.executeJavaScript('typeof window.lcode'),'undefined')
      assert.ok((await page.executeJavaScript('document.querySelector("#update-detail").innerText')).includes(expected))
      // 回答会立即销毁确认页。先让 executeJavaScript 返回，再以视图移除和实际授权结果为准。
      const selector = yes ? '.update-actions .btn.primary' : '.update-actions .btn:not(.primary)'
      await page.executeJavaScript(`void setTimeout(() => document.querySelector("${selector}").click(), 50)`)
      await until(()=>win.contentView.children.length===0)
      await wait(200)
    }
    await until(()=>js('!!document.querySelector(".snav [href=\\"#automation\\"]")'))
    if(stage==='first'){
      await js('window.lcode.workspaceTrust.set('+JSON.stringify({workspace:join(root,'project'),trusted:true})+')')
      await click('a[href="#automation"]')
      await until(()=>js('!!document.querySelector(".auto-prefs")'))
      await js(`(()=>{const el=document.querySelector('.auto-sentence input')
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(el,'每个工作日 18:00 汇总项目变更')
        el.dispatchEvent(new Event('input',{bubbles:true}))})()`)
      await click('.auto-sentence button')
      assert.equal(await js("document.querySelector('.auto-fields input').value"),'每个工作日 18:00 汇总项目变更')
      assert.equal(await js("document.querySelectorAll('.auto-week [aria-pressed=true]').length"),5)
      await js("const trigger=document.querySelectorAll('.auto-fields select')[1];trigger.value='manual';trigger.dispatchEvent(new Event('change',{bubbles:true}))")
      console.log('自动化草案和计划预览通过')
      assert.ok(await js('document.querySelector(".auto-grid").scrollWidth <= document.querySelector(".auto-grid").clientWidth'))
      await click('.auto-panel footer .primary')
      await answer(false)
      console.log('拒绝授权')
      assert.equal((await state()).rules.length,0)
      await click('.auto-panel footer .primary')
      await answer(true)
      console.log('独立授权通过')
      await until(()=>js('!!document.querySelector(".auto-summary")'))
      const s=await state()
      assert.equal(s.rules.length,1)
      assert.equal(s.rules[0].trigger.kind,'manual')
      assert.equal(s.background,false)
      await api({op:'control',command:'pause',id:s.rules[0].id})
      const enabling=api({op:'background',enabled:true})
      await answer(true,'托盘')
      assert.equal((await enabling).background,true)
      win.close()
      await wait(200)
      assert.equal(win.isDestroyed(),false)
      assert.equal(win.isVisible(),false)
    } else {
      const s=await state()
      assert.equal(s.rules.length,1)
      assert.equal(s.rules[0].status,'paused')
      assert.equal(s.background,true)
      assert.equal((await api({op:'background',enabled:false})).background,false)
      console.log('托盘关闭、后台启动参数、重启保留和取消通过')
      assert.equal(s.runs.length,0)
      const result=await api({op:'control',command:'revoke',id:s.rules[0].id})
      assert.equal(result.rules[0].status,'revoked')
    }
    fs.writeFileSync(join(root,stage+'.ok'),'')
  }
  check().then(()=>app.quit(),e=>{console.error(e);app.exit(1)})
}
