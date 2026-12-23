import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { normalizePath } from '@lcode/util'
import type { ShellRunOpts } from '@lcode/shell'
import { StudioHost } from '@lcode/plugin-host'
import { defaults, schedule, type Draft } from '@lcode/automation'
import { createLocalWorkspaceTrust } from '@lcode/permission-presets'
import { Automation } from './index.ts'
import { Journal } from './journal.ts'

let home: string, root: string, now: number, draft: Draft, auto: Automation
const open = () => new Automation({ home, studio: new StudioHost(home), shell: { run }, readOnly: () => false, enabledPlugins: () => [] }, () => now)
const result = { kind: 'foreground' as const, exitCode: 0, stderr: '', stdout: '# tests 1\n# pass 1', aborted: false,
  signal: null, timedOut: false, timeoutMs: 5000, sandbox: { enforced: true } }
const perform = async (_argv: readonly string[], opts?: ShellRunOpts) => {
  expect(opts?.sandboxPolicy).toEqual({ mode:'workspace-write', workspaceRoot:root, allowNetwork:false })
  opts!.unattended!.beforeSpawn()
  return result
}
const run = vi.fn(perform)
function add(d = draft) { return auto.enable(d,auto.preview(d)) }
const rule = () => auto.snapshot().rules[0]!

beforeEach(() => {
  home = normalizePath(mkdtempSync(join(tmpdir(),'lcode-auto-')))
  root = normalizePath(join(home,'project'))
  mkdirSync(root)
  now = +new Date(2026, 10, 4, 12)
  createLocalWorkspaceTrust({ home, now: () => now }).setTrusted(root,true)
  draft = { name:'检查', workspace:root, trigger:{kind:'interval',minutes:1}, action:{kind:'check',command:'node --test'}, budget:{...defaults} }
  run.mockReset().mockImplementation(perform)
  auto = open()
})
afterEach(async () => {
  await auto.close()
  rmSync(home,{recursive:true,force:true,maxRetries:3})
})

it('休眠合并、进程互斥、重启及删除投影后不重放', async () => {
  add()
  const other = open()
  try {
    now += 20 * 60000
    await Promise.all([auto.tick(),other.tick(),auto.tick()])
    expect(auto.snapshot().owner).toBe(true)
    expect(other.snapshot().owner).toBe(false)
    expect(other.snapshot().runs[0]?.status).toBe('completed')
  } finally { await other.close() }
  await auto.close()
  rmSync(join(home,'automation/projection.sqlite'))
  auto = open()
  await auto.tick()
  expect(run).toHaveBeenCalledTimes(1)
  now += 60000
  await auto.tick()
  expect(auto.snapshot().runs).toHaveLength(2)
})

it('跨两周离线后合并错过的工作日，过期授权不补跑，时钟回拨不重复执行', async () => {
  const trigger = { kind: 'calendar' as const, days: [1, 2, 3, 4, 5], time: '18:00' }
  const active = add({ ...draft, trigger })
  const expired = add({ ...draft, trigger, budget: { ...defaults, days: 7 } })
  await auto.close()
  now = +new Date(2026, 10, 18, 20)
  auto = open()
  await auto.tick()
  await auto.tick()
  const rules = auto.snapshot().rules
  expect(rules.find(r => r.id === expired)).toMatchObject({ status: 'paused', blocked: '授权已过期' })
  expect(rules.find(r => r.id === active)?.cursor).toBe(+new Date(2026, 10, 18, 18))
  now -= 86400000
  await auto.tick()
  now += 86400000
  await auto.tick()
  expect(run).toHaveBeenCalledTimes(1)
  now += 86400000
  await auto.tick()
  expect(run).toHaveBeenCalledTimes(2)
})

it('崩溃时已有领取记录，必须核实并恢复，不能重放命令',async()=>{
  const id = add()
  const j = new Journal(home)
  j.access(rules => j.append('claim',now,rules.get(id)!,{id:'interrupted',rule:id,status:'running',started:now,
    detail:'',evidence:['执行'],reason:'计划'}))
  j.close()
  now += 60000
  await auto.tick()
  expect(rule()).toMatchObject({status:'review',last:{status:'unknown'}})
  expect(()=>auto.control(id,'resume')).toThrow()
  auto.control(id,'review')
  auto.control(id,'resume')
  await auto.tick()
  expect(run).not.toHaveBeenCalled()
})

it('另一连接可暂停、恢复和永久撤销，离线期间不补跑被暂停的计划',async()=>{
  const id = add()
  await auto.tick()
  const other = open()
  try {
    other.control(id,'pause')
    now+=600000
    await auto.tick()
    other.control(id,'resume')
    await auto.tick()
    other.control(id,'run')
    expect(()=>other.control(id,'run')).toThrow()
    await auto.tick()
    other.control(id,'revoke')
    expect(()=>other.control(id,'resume')).toThrow()
    now+=60000
    await auto.tick()
    expect(run).toHaveBeenCalledTimes(1)
  } finally { await other.close() }
})

it('撤销会打断运行中的命令，迟到结果不算成功',async()=>{
  const id = add()
  run.mockImplementationOnce(async (argv,opts) => {
    await perform(argv,opts)
    auto.control(id,'revoke')
    await new Promise(resolve=>opts!.signal!.addEventListener('abort',resolve,{once:true}))
    return result
  })
  now += 60000
  await auto.tick()
  expect(rule()).toMatchObject({status:'revoked',last:{status:'unknown'}})
})

it('只有成功结果触发下游，同一结果只执行一次，空测试不通过',async()=>{
  const first = add()
  add({...draft,trigger:{kind:'after',rule:first}})
  now+=60000
  run.mockResolvedValueOnce({...result,stdout:'# tests 0'})
  await auto.tick()
  await auto.tick()
  expect(run).toHaveBeenCalledTimes(1)
  expect(auto.snapshot().runs[0]?.status).toBe('failed')
  now+=60000
  await auto.tick()
  await auto.tick()
  await auto.tick()
  expect(run).toHaveBeenCalledTimes(3)
})

it('每月预算包含失败，跨天也不会自动绕过',async()=>{
  const id=add({...draft,budget:{...defaults,perMonth:1}})
  now+=60000
  run.mockResolvedValueOnce({...result,exitCode:1})
  await auto.tick()
  now+=86400000
  await auto.tick()
  expect(rule().blocked).toContain('上限')
  auto.control(id,'resume')
  now+=60000
  await auto.tick()
  expect(run).toHaveBeenCalledTimes(1)
})

it('授权到期、工作区撤销后重授、非法命令和越界监视均不执行',async()=>{
  add()
  const old = auto.preview(draft)
  createLocalWorkspaceTrust({home,now:()=>now+1}).setTrusted(root,true)
  expect(()=>auto.enable(draft,old)).toThrow()
  now+=60000
  await auto.tick()
  expect(rule().status).toBe('paused')
  add()
  now+=31*86400000
  await auto.tick()
  expect(rule().blocked).toContain('过期')
  expect(()=>add({...draft,action:{kind:'check',command:'anything' as 'node --test'}})).toThrow()
  expect(()=>add({...draft,trigger:{kind:'file',path:'../outside'}})).toThrow()
  expect(()=>add({...draft,trigger:{kind:'file',path:'in.txt'}})).toThrow()
  expect(run).not.toHaveBeenCalled()
})

it('试运行只执行一次，不激活计划', async()=>{
  const id = auto.enable(draft,auto.preview(draft),true)
  await auto.tick()
  now+=60000
  await auto.tick()
  expect(run).toHaveBeenCalledTimes(1)
  expect(()=>auto.control(id,'run')).toThrow()
})

it('相邻 Git 变化合并，记录稳定后的 HEAD', async()=>{
  mkdirSync(join(root,'.git'))
  const file=join(root,'.git/HEAD')
  writeFileSync(file,'0'.repeat(40))
  add({...draft,trigger:{kind:'commit'}})
  for(const c of ['1','2','3']){
    writeFileSync(file,c.repeat(40))
    now+=1000
    await auto.tick()
  }
  expect(run).not.toHaveBeenCalled()
  now+=2000
  await auto.tick()
  expect(rule().sample).toBe('3'.repeat(40))
  expect(run).toHaveBeenCalledTimes(1)
})

it('超时后结果未知，日预算包含首次失败，跨日恢复不补历史',async()=>{
  const id=add({...draft,budget:{...defaults,timeoutSeconds:1,perDay:1}})
  run.mockImplementationOnce(async (argv,opts)=>{
    await perform(argv,opts)
    now+=1500
    return result
  })
  now+=60000
  await auto.tick()
  expect(rule()).toMatchObject({status:'review',last:{status:'unknown'}})
  auto.control(id,'review')
  auto.control(id,'resume')
  now+=60000
  await auto.tick()
  expect(rule().blocked).toContain('上限')
  expect(run).toHaveBeenCalledTimes(1)
  now+=86400000
  auto.control(id,'resume')
  await auto.tick()
  expect(run).toHaveBeenCalledTimes(1)
})

it('监听文件只读取元数据，稳定后仅触发一次',async()=>{
  add({...draft,action:{kind:'summary'},trigger:{kind:'file',path:'note.txt'}})
  const execute = vi.spyOn(auto.actions,'execute').mockResolvedValue({failed:'',output:'ok'})
  writeFileSync(join(root,'note.txt'),'new')
  await auto.tick()
  now+=2500
  await auto.tick()
  await auto.tick()
  expect(execute).toHaveBeenCalledTimes(1)
  expect(run).not.toHaveBeenCalled()
})

it('日志尾部损坏时拒绝调度，保留原文',async()=>{
  add()
  const path=join(home,'automation/events.jsonl')
  appendFileSync(path,'{"v":')
  now+=60000
  await expect(auto.tick()).rejects.toThrow('不完整')
  expect(readFileSync(path,'utf8')).toMatch(/"v":$/)
  expect(run).not.toHaveBeenCalled()
})

it('本地日历按星期取上次和下次，单次计划到期后不复跑',async()=>{
  const t = {kind:'calendar' as const,days:[1,2,3,4,5],time:'18:00'}
  const at = +new Date(2026,10,6,20)
  expect(schedule(t,0,at)).toBe(+new Date(2026,10,6,18))
  expect(schedule(t,0,at,true)).toBe(+new Date(2026,10,9,18))
  add({...draft,trigger:{kind:'once',at}})
  now=at
  await auto.tick()
  await auto.tick()
  expect(rule().status).toBe('completed')
  expect(run).toHaveBeenCalledTimes(1)
})
