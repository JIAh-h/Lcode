// Real renderer, ephemeral loopback server, no user profile, no model.
const assert = require('node:assert/strict')
const { join } = require('node:path')
const { once } = require('node:events')
const { createServer } = require('node:http')
const { spawnSync } = require('node:child_process')
const { mkdtempSync, rmSync } = require('node:fs')
const { tmpdir } = require('node:os')
if (!process.versions.electron) {
  const { buildSync } = require('esbuild')
  const dir = mkdtempSync(join(tmpdir(), 'lcode-ui-check-'))
  const env = { ...process.env, UI_FIXTURE_DIR: dir }
  delete env.ELECTRON_RUN_AS_NODE
  try {
    buildSync({ absWorkingDir: join(__dirname,'..'), platform:'node', format:'cjs', bundle:true, external:['electron'],
      stdin: { contents: "export * from './electron/ui-browser.ts';export * from '@lcode/tool-ui'", resolveDir:join(__dirname,'..') },
      outfile:join(dir,'driver.cjs') })
    const result = spawnSync(require('./prepare-electron.cjs')(), ['--user-data-dir=' + join(dir,'profile'),__filename],
      { env, windowsHide:true, timeout:120000, stdio:'inherit' })
    if (result.error) throw result.error
    if (result.status !== 0) { console.error('Electron exit',result.status,result.signal); process.exitCode = 1 }
    if (process.platform === 'win32') setTimeout(()=>{},2500)
  } finally { rmSync(dir,{recursive:true,force:true,maxRetries:8}) }
} else {
  const { app } = require('electron')
  const { browserDriver, createUiRunner } = require(join(process.env.UI_FIXTURE_DIR,'driver.cjs'))
  app.disableHardwareAcceleration()
  app.on('window-all-closed', () => {})
  app.whenReady().then(async () => {
    let outside = 0
    const projects = require('../../../evals/ui/projects.json')
    const other = createServer((_req,res) => { outside++;res.end('no') }).listen(0,'127.0.0.1')
    await once(other,'listening')
    const server = createServer((req,res) => {
      res.setHeader('Content-Type','text/html;charset=utf-8')
      for (const project of projects) {
        if (req.url === '/before/'+project.id) return res.end(project.html)
        if (req.url === '/after/'+project.id) return res.end(project.html.replace(project.fix.old,project.fix.new))
      }
      if (req.url === '/project') {
        res.end(`<!doctype html><meta charset="utf-8">
          <input aria-label="Project" id="field"><button id="save">Save</button>
          <button id="clear">Clear</button><input type="checkbox" aria-label="Preview" id="preview">
          <button disabled>Disabled</button><button>Duplicate</button><button>Duplicate</button>
          <select id="color" aria-label="Color"><option></option><option>red</option><option>blue</option></select>
          <p id="width"></p><output id="result">Pending</output>
          <script>
            const byId=id=>document.getElementById(id), field=byId('field'), result=byId('result')
            byId('width').textContent=innerWidth
            let timer
            function show(text){clearTimeout(timer); result.textContent=text}
            byId('save').onclick=()=>{
              clearTimeout(timer)
              timer=setTimeout(()=>show(field.value ? 'Saved '+field.value : 'Required'),150)
            }
            field.onkeydown=e=>{if(e.key==='Enter')byId('save').click()}
            byId('clear').onclick=()=>{field.value='';show('Cleared')}
            byId('preview').onchange=e=>show('Preview '+(e.target.checked?'on':'off'))
            byId('color').onchange=e=>show('Color '+e.target.value)
          </script>`)
        return
      }
      if (req.url === '/fields') {
        res.end('<input type="password" id="field"><button>同名</button><button>同名</button><button disabled>禁止</button>')
        return
      }
      if (req.url === '/late') {
        res.end('<button disabled>Start</button><output></output><script>const b=document.querySelector("button");let count=0;' +
          'setTimeout(()=>b.disabled=false,450);b.onclick=()=>document.querySelector("output").textContent="Count "+(++count)</script>')
        return
      }
      res.end('<html><body><h1>初始</h1><input aria-label="项目名"><button>保存</button><output id="message"></output>' +
        '<img src="http://127.0.0.1:'+other.address().port+'/blocked"><script>const input=document.querySelector("input");' +
        'input.onkeydown=e=>{document.querySelector("output").textContent=e.key};' +
        'if(localStorage.visited)document.querySelector("h1").textContent="已访问"; localStorage.visited="yes";'+
        'document.querySelector("button").onclick=()=>{setTimeout(()=>document.querySelector("output").textContent=input.value+"已保存",180)};' +
        'document.body.insertAdjacentHTML("beforeend","<p>"+innerWidth+"</p>")</script></body></html>')
    }).listen(0,'127.0.0.1')
    await once(server,'listening')
    const target = 'http://127.0.0.1:' + server.address().port
    const frames = []
    const runner = createUiRunner({ access: () => ({root:process.env.UI_FIXTURE_DIR,full:false,trustedAt:1}),
      approve:async()=>true, drivers:{browser:browserDriver(png=>{
        assert.ok(png.length > 500)
        return { type:'image-ref', hash:require('node:crypto').createHash('sha256').update(png).digest('hex'),mediaType:'image/png',bytes:png.length }
      }, event => frames.push(event))} })
    const req = { sessionId:'tmp',callId:'ui',signal:AbortSignal.timeout(60000) }
    for (const mobile of [false,true]) {
      const result = await runner.run({target,mobile,steps:[
        {op:'assert',target:mobile?'400':'1280'}, {op:'fill',target:'项目名',value:'Lcode'},
        {op:'click',target:'保存'}, {op:'assert',target:'Lcode已保存'}, {op:'screenshot'},
      ]},req)
      console.log(result.proof.status, result.untrustedPage, result.issues)
      assert.equal(result.proof.status,'passed')
      assert.ok(result.proof.entries.at(-1).image)
      assert.equal(outside,0)
    }
    assert.ok(frames.some(f=>f.sessionId==='tmp' && f.frame && f.op==='fill' && f.point?.x>0 && f.point.x<=1))
    assert.equal(frames.at(-1).done,'passed')
    const late = await runner.run({target:target+'/late',steps:[{op:'click',target:'Start'},{op:'assert',target:'Count 1'}]},req)
    assert.equal(late.proof.status,'passed')
    const fresh = await runner.run({ target,steps:[{op:'observe'}] },req)
    assert.ok(!fresh.untrustedPage.some(v=>v.includes('已访问')))
    assert.equal(fresh.proof.status,'unverified')
    const keyboard = await runner.run({ target, steps:[{op:'press',target:'项目名',value:'Enter'},{op:'assert',target:'Enter'}] },req)
    assert.equal(keyboard.proof.status,'passed')
    frames.length = 0
    for (const [step,error] of [
      [{op:'fill',target:'#field',value:'test'}, /不可操作/],
      [{op:'click',target:'同名'}, /多个控件/],
      [{op:'click',target:'禁止'}, /不可操作/],
      [{op:'screenshot'}, /敏感/],
    ]) await assert.rejects(runner.run({target:target+'/fields',steps:[step]},req),error)
    assert.equal(frames.some(f=>!!f.frame),false)
    const controller = new AbortController()
    const waiting = runner.run({target, steps:[{op:'wait',target:'等待中'},{op:'click',target:'保存'}]}, {...req,signal:controller.signal})
    setTimeout(()=>controller.abort(), 400)
    await assert.rejects(waiting)
    assert.equal(require('electron').BaseWindow.getAllWindows().length,0)
    const mismatch = await runner.run({target,steps:[{op:'assert',target:'不存在'},{op:'click',target:'保存'}]},req)
    assert.equal(mismatch.proof.status,'failed')
    assert.equal(mismatch.proof.entries.length,1)
    assert.equal(outside,0)
    await require('./ui-regression.cjs')(runner,'web',target+'/project')
    // Replay the model's recorded edits against the held-out inputs without calling a model.
    for (const project of projects) {
      for (const stage of ['before','after']) {
        const result = await runner.run({target:target+'/'+stage+'/'+project.id, steps:project.extra},
          { ...req, signal:AbortSignal.timeout(15000) })
        assert.equal(result.proof.status,stage==='before'?'failed':'passed',project.id)
      }
      console.log('Project replay OK',project.id)
    }
    assert.equal(outside,0)
    runner.dispose()
    server.close(); other.close()
    console.log('UI Chromium smoke passed')
    app.exit(0)
  }).catch(e=>{console.error(e);app.exit(1)})
}
