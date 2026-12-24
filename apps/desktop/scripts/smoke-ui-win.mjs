// A disposable WPF app, separate from both Lcode and the user's windows.
// pnpm --filter @lcode/desktop smoke:ui-win
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { createUiRunner, windowsDriver } from '@lcode/tool-ui'
import replay from './ui-regression.cjs'
import { createLocalSubprocess } from '../../../packages/subprocess/subprocess-local/src/index.ts'

assert.equal(process.platform,'win32')
const root = mkdtempSync(join(tmpdir(), 'lcode-uia-'))
const src = join(root, 'Form.cs')
const target = 'Fixture.exe'
const save = png => {
  assert.ok(png.length > 500)
  return { type:'image-ref', hash:createHash('sha256').update(png).digest('hex'),mediaType:'image/png',bytes:png.length }
}
const ui = createUiRunner({
  access: () => ({ root, trustedAt: 1, full: true }),
  approve: async (_, summary) => summary.includes('SHA-256') && summary.includes(target),
  drivers: { windows: windowsDriver(createLocalSubprocess(),save) },
})
try {
  writeFileSync(src, String.raw`
using System;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Automation;
class TestForm {
  [STAThread] static void Main() {
    var f = new Window { Title="Lcode UIA test", Width=320, Height=264, ShowActivated=false };
    var t = new TextBox { Name="field" };
    AutomationProperties.SetName(t,"Project");
    var b = new Button { Name="save", Content="Save" };
    var r = new TextBlock { Text="Pending" };
    var clear = new Button { Name="clear", Content="Clear" };
    var preview = new CheckBox { Name="preview", Content="Preview" };
    var disabled = new Button { Content="Disabled", IsEnabled=false };
    b.Click += (s,e) => { r.Text=t.Text=="" ? "Required" : "Saved "+t.Text; };
    clear.Click += (s,e) => { t.Clear(); r.Text="Cleared"; };
    preview.Checked += (s,e) => { r.Text="Preview on"; };
    preview.Unchecked += (s,e) => { r.Text="Preview off"; };
    f.Content=new StackPanel { Margin=new Thickness(12), Children={t,b,r,clear,preview,disabled} };
    new Application().Run(f);
  }
}`)
  const framework=join(process.env.SystemRoot,'Microsoft.NET','Framework64','v4.0.30319')
  execFileSync(join(framework,'csc.exe'),
    ['/nologo','/target:winexe','/out:'+join(root,target),'/lib:'+join(framework,'WPF'),'/r:PresentationCore.dll,PresentationFramework.dll,WindowsBase.dll,System.Xaml.dll',src],{windowsHide:true})
  const req = {sessionId:'isolated',callId:'win',signal:AbortSignal.timeout(30000)}
  const result=await ui.run({target,steps:[
    {op:'observe'},{op:'assert',target:'Pending'}, {op:'fill',target:'Project',value:'Lcode'},
    {op:'click',target:'Save'}, {op:'assert',target:'Saved Lcode'}, {op:'screenshot'},
  ]},req)
  console.log(result.untrustedPage,result.proof.entries)
  assert.equal(result.proof.status,'passed')
  assert.ok(result.proof.entries.at(-1).image)
  const controller = new AbortController()
  const launch = windowsDriver(createLocalSubprocess(),save)
  const driver = await launch({target:join(root,target),steps:[],mobile:false},controller.signal)
  try {
    const pending = driver.step({op:'wait',target:'Missing'}, controller.signal)
    setTimeout(() => controller.abort(), 150)
    await assert.rejects(pending, {name:'AbortError'})
    await assert.rejects(driver.step({op:'click',target:'Save'},controller.signal), {name:'AbortError'})
  } finally { await driver.close() }
  await replay(ui,'win',target)
  console.log('Windows UI Automation smoke passed')
} finally {
  ui.dispose()
  await rm(root,{recursive:true,force:true,maxRetries:10,retryDelay:150})
}
