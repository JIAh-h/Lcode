// Run after the desktop build. Real Lcode shell, disposable local services, no account or credentials.
const { spawn, spawnSync } = require('node:child_process')
const { join, resolve } = require('node:path')
const { tmpdir } = require('node:os')
const { once } = require('node:events')
const { createServer } = require('node:http')
const { setTimeout: wait } = require('node:timers/promises')
const fs = require('node:fs')
const assert = require('node:assert/strict')
const test = require('../../../evals/ui/cases.json')[1]
const modelPort = 19257
const site = 'http://127.0.0.1:19258/'

if (!process.versions.electron) {
  const dir = fs.mkdtempSync(join(tmpdir(),'lcode-preview-'))
  const env = { ...process.env, NODE_ENV:'production', LCODE_HOME:join(dir,'home'), PREVIEW_FIXTURE:dir }
  delete env.ELECTRON_RUN_AS_NODE
  delete env.VITE_DEV_SERVER_URL
  const fake = spawn(process.execPath,[join(__dirname,'fake-model-server.mjs')],{
    env:{...env, FAKE_PORT:String(modelPort), FAKE_TOOL:'ui_test', FAKE_MODE:'tool', FAKE_STEPS:'1',
      FAKE_TOOL_ARGS:JSON.stringify({target:site,steps:test.steps}), FAKE_FINAL:'检查已结束，请查看实际断言。'},
    windowsHide:true, stdio:'ignore',
  })
  try {
    const result = spawnSync(require('./prepare-electron.cjs')(),['--user-data-dir='+join(dir,'profile'),__filename],
      { env, stdio:'inherit', windowsHide:true, timeout:70000 })
    if (result.error) throw result.error
    assert.equal(result.status,0)
    assert.ok(fs.existsSync(join(dir,'passed')))
  } finally {
    setTimeout(()=>{},2500)
    fake.kill()
    fs.rmSync(dir,{recursive:true,force:true,maxRetries:10})
  }
} else {
  const { app, BrowserWindow } = require('electron')
  const dir = process.env.PREVIEW_FIXTURE
  assert.equal(process.env.LCODE_HOME,join(dir,'home'))
  app.disableHardwareAcceleration()
  app.on('browser-window-created',(_,win)=>win.setOpacity(0))
  require('../dist/main.js')
  async function check(){
    const server = createServer((_req,res)=>{
      res.setHeader('Content-Type','text/html; charset=utf-8')
      res.end(`<!doctype html><html lang="zh"><style>
        body {margin:0;background:#f1f5fb;color:#152743;font:22px system-ui}
        main {width:620px;margin:130px auto;background:white;border-radius:24px;padding:45px;box-shadow:0 12px 48px #39456818}
        h1 {font-size:40px;margin:0 0 32px} label {display:block;margin-bottom:12px}
        input,button {font:inherit;border:2px solid #d2dced;border-radius:13px;padding:15px 25px}
        input {width:365px} button {margin-left:15px;border-color:#245bde;color:white;background:#245bde}
        output {display:block;color:#247351;margin-top:24px}
      </style><main><h1>项目设置</h1><label for="field">Project</label>
        <input id="field"><button id="save">Save</button><output>Pending</output>
      </main><script>document.querySelector('button').onclick=()=>setTimeout(()=>{
        document.querySelector('output').textContent='Saved '+document.querySelector('input').value
      },1200)</script></html>`)
    }).listen(19258,'127.0.0.1')
    await once(server,'listening')
    await app.whenReady()
    while(!BrowserWindow.getAllWindows().length) await wait(80)
    const win=BrowserWindow.getAllWindows()[0], wc=win.webContents
    wc.setBackgroundThrottling(false)
    const js=code=>wc.executeJavaScript(code)
    const api=(method,args)=>js('window.lcode.'+method+'('+JSON.stringify(args)+')')
    async function until(code) {
      for(let i=0;i<190;i++) {if(await js(code))return;await wait(65)}
      throw Error(code+' '+await js('document.body.innerText.slice(-700)'))
    }
    await until('!!window.lcode?.session && !!document.querySelector(".shell")')
    await api('model.save',{label:'ui-test',model:'deepseek-flash',base_url:'http://127.0.0.1:'+modelPort,api_key:'sk-smoke-test'})
    const project=join(dir,'project')
    fs.mkdirSync(project)
    const {session_id}=await api('session.create',{cwd:project,title:test.name})
    await api('workspaceTrust.set',{session_id,workspace:project,trusted:true})
    await api('permissions.set',{preset:'完全访问'})
    await js('location.hash='+JSON.stringify('#/sessions/'+session_id))
    await until('!!document.querySelector(".workspace .wsrow")')
    await api('agent.send',{session_id,text:'验证页面 '+site+' 显示「'+test.steps.find(s=>s.op==='assert').target+'」'})
    await until('!!document.querySelector(".ap-action")')
    const summary=await js('document.querySelector(".ap-action").innerText')
    assert.ok(summary.includes(site) && summary.includes('screenshot'),summary)
    await js('document.querySelector(".ap-foot .primary").click()')
    await until('!!document.querySelector(".browser-peek img")?.naturalWidth')
    assert.equal(await js('!!document.activeElement?.closest(".browser-peek")'),false)
    await until('!!document.querySelector(".browser-peek-pointer")')
    if(process.env.PREVIEW_CAPTURE)fs.writeFileSync(resolve(__dirname,'../../../out/h19-live.png'),(await wc.capturePage()).toPNG())
    await until('document.querySelector(".browser-peek")?.dataset.state==="passed"')
    await until('!!document.querySelector(".task-progress-passed")')
    await wait(230)
    assert.equal(await js('document.querySelector(".browser-peek").scrollWidth > document.querySelector(".browser-peek").clientWidth'),false)
    if(process.env.PREVIEW_CAPTURE)fs.writeFileSync(resolve(__dirname,'../../../out/h19-preview.png'),(await wc.capturePage()).toPNG())
    win.setSize(960,650)
    await wait(200)
    assert.equal(await js('document.querySelector(".browser-peek").scrollWidth > document.querySelector(".browser-peek").clientWidth'),false)
    if(process.env.PREVIEW_CAPTURE)fs.writeFileSync(resolve(__dirname,'../../../out/h19-narrow.png'),(await wc.capturePage()).toPNG())
    win.setSize(1280,800)
    await js('document.querySelector(".browser-peek-toggle").click()')
    await until('!document.querySelector(".browser-peek img")')
    await js('location.hash+="/replay"')
    await until('!!document.querySelector(".trace-row")')
    await js('document.querySelector(".trace-row.replay-item").click()')
    await until('!!document.querySelector(".trace-ui-proof img")?.naturalWidth')
    if(process.env.PREVIEW_CAPTURE)fs.writeFileSync(resolve(__dirname,'../../../out/h19-trace.png'),(await wc.capturePage()).toPNG())
    server.close()
    fs.writeFileSync(join(dir,'passed'),'ok')
    console.log('Browser preview, task review and trace screenshot OK')
  }
  check().then(()=>app.quit(),err=>{console.error(err);app.exit(1)})
}
