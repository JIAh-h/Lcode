import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { asSessionId, normalizePath } from '@lcode/util'
import { deriveChatTodos, deriveDeliverables, deriveTaskProgress, InMemorySessionStore, isTaskCheckCommand } from '@lcode/session'
import type { SessionRole, UserMessage } from '@lcode/session'
import { intent } from './intent.ts'
import { budgetReason, discoverChecks, modulePlan } from './planning.ts'
import { createTaskPolicy, parseTask, taskPrompt } from './task.ts'

let root: string
let session: InMemorySessionStore
let controller: AbortController
let turn: number

beforeEach(async () => {
  root = normalizePath(await mkdtemp(join(tmpdir(), 'lcode-task-')))
  session = new InMemorySessionStore(asSessionId('test'))
  controller = new AbortController()
  turn = 0
})
afterEach(async () => { await rm(root, { recursive: true, force: true }) })

function start(content?: UserMessage['content'], role: SessionRole = 'normal', trusted?: boolean) {
  const resumedFrom = content === undefined ? turn : undefined
  session.append({ type: 'turn/start', data: { turn: ++turn } })
  if (content !== undefined) session.append({ type: 'user/message', data: { role: 'user', content } })
  const prepare = createTaskPolicy(() => root, trusted === undefined ? undefined : () => trusted)
  return prepare({ session, turn, resumedFrom, sessionId: 'test', role, signal: controller.signal })
}
const progress = () => deriveTaskProgress(session.events())
const end = (reason: 'completed' | 'cancelled' = 'completed') => session.append({ type: 'turn/end', data: { turn, reason } })

describe('显式任务的执行边界', () => {
  it('仅接受当前轮宿主断言，后续编辑、错误目标和插件自述均不能证明界面通过', async () => {
    const target = 'http://localhost:4000/'
    for (const variant of ['passed','failed','observe','stale','wrong','text','label','viewport','plan','changed','untrusted']) {
      const p = await start('验证页面 ' + target + (variant === 'viewport' ? ' 在窄屏' : '') + ' 是否显示「已保存」','normal',true)
      const step = variant === 'observe' ? { op:'observe' } : { op:'assert', target:variant === 'label' ? '其他内容' : '已保存' }
      const more = variant === 'changed' ? [{op:'click', target:'重置'}, {op:'assert',target:'其他内容'}] : []
      const args = JSON.stringify({target, steps:[variant === 'plan' ? {op:'observe'} : step, ...more]})
      p!.beforeTool?.({name:'ui_test',arguments:args,callId:'u'})
      session.append({ type:'tool/call',data:{turn,step:1,callId:'u',name:'ui_test',arguments:args} })
      const entry = {step:1,elapsed:20,op:step.op,target:step.target ?? '',ok:variant!=='failed'}
      const uiProofs = [{root:variant === 'untrusted' ? 'elsewhere' : root,target:variant==='wrong'?target+'other':target,mobile:false,
        status:variant==='failed'?'failed':variant==='observe'?'unverified':'passed',
        entries:[entry,...more.map((item,i)=>({...item,step:i+2,elapsed:1,ok:true}))]}]
      session.append({type:'tool/result', data:{turn,step:1,meta:variant==='text'?{}:{uiProofs},
        message:{role:'user',toolCallId:'u',isError:false,content:JSON.stringify({uiProofs})}}})
      if (variant==='stale') session.append({type:'tool/call',data:{turn,step:2,callId:'w',name:'edit',arguments:'{}'}})
      expect(await p!.requestNextStep(2)).toBe(false)
      expect(progress()?.status, variant).toBe(variant==='passed'?'passed':variant==='failed'?'failed':'unverified')
      end()
    }
  })
  it('按目标、宽窄视口和动作顺序独立核对，不能用一个页面的成功代替另一个', async () => {
    const url = 'http://localhost:4100/'
    const exe = 'build/demo.exe'
    async function review(goal: string, ...plans: {target:string; mobile?:boolean; raw?:string; pending?:boolean; missing?:boolean;
      action?:'click'|'observe'|'recheck'; plugin?:boolean; input?:string}[]) {
      const policy = await start('验证界面 ' + goal, 'normal', true)
      for (const [i, plan] of plans.entries()) {
        const {target,mobile=false,pending} = plan
        const change = plan.input ? {op:'fill',target:'Name',value:plan.input} : {op:'click',target:'Reset'}
        const check = {op:'assert',target:'Ready'}
        const steps = plan.action === 'click' ? [change] : plan.action === 'observe' ? [{op:'observe'}]
          : plan.action === 'recheck' ? [change,check] : pending ? [check,change] : [check]
        const args = plan.plugin ? '{}' : JSON.stringify({target:plan.raw ?? target,mobile,steps:plan.missing?[]:steps})
        const callId = 'screen'+i
        const coords = {turn,step:i+1}
        session.append({type:'tool/call',data:{...coords,callId,name:plan.plugin?'plugin_call':'ui_test',arguments:args}})
        const entries = steps.map((s,j)=>({op:s.op,target:'target' in s?s.target:'',ok:true,elapsed:20,step:j+1}))
        const uiProofs = [{root,target,mobile,status:steps.at(-1)?.op === 'assert'?'passed':'unverified',entries}]
        session.append({type:'tool/result',data:{...coords,meta:{uiProofs},
          message:{role:'user',content:'',toolCallId:callId,isError:false}}})
      }
      expect(await policy!.requestNextStep(4)).toBe(false)
      const result = progress()
      end()
      return result
    }
    expect((await review('显示「Ready」',{target:url}))?.status).toBe('passed')
    expect((await review('宽屏和窄屏',{target:url},{target:url,mobile:true}))?.status).toBe('passed')
    expect((await review('宽屏',{target:url,mobile:true}))?.status).toBe('unverified')
    expect((await review('build\\demo.exe',{target:exe}))?.status).toBe('passed')
    expect((await review('other.exe',{target:exe}))?.status).toBe('unverified')
    expect((await review(url.slice(0,-1),{target:url}))?.status).toBe('passed')
    expect((await review(url,{target:url,missing:true}))?.status).toBe('unverified')
    expect((await review(url,{target:url,raw:'http://!%'}))?.status).toBe('unverified')
    expect((await review(url,{target:url},{target:url,mobile:true,pending:true}))?.status).toBe('unverified')
    const reset = {target:url,action:'click'} as const
    const observe = {target:url,action:'observe'} as const
    const recheck = {target:url,action:'recheck'} as const
    expect((await review(url,{target:url},reset))?.status).toBe('unverified')
    expect((await review(url,{target:url},observe))?.status).toBe('passed')
    expect((await review(url,{target:url},reset,observe))?.status).toBe('unverified')
    expect((await review(url,reset,{target:url}))?.status).toBe('unverified')
    expect((await review(url,reset,{...recheck,mobile:true}))?.status).toBe('unverified')
    expect((await review(url,{...reset,input:'A'},{...recheck,input:'B'}))?.status).toBe('unverified')
    expect((await review(url,{...recheck,plugin:true}))?.status).toBe('passed')
    expect((await review(url,reset,recheck))?.status).toBe('passed')
  })
  it('界面指令先遵守只读限制并区分咨询', () => {
    expect(intent('验证页面是否显示已保存')).toBe('work')
    expect(intent('通过验收插件验证网页')).toBe('work')
    expect(intent('验证页面是否可行？')).toBe('consult')
    expect(intent('检查网页，只读分析')).toBe('read')
  })
  it('可信项目续跑对比写入摘要和未改目标，保护用户改动直到重新读取并精确编辑', async () => {
    await writeFile(join(root, 'same.ts'), '相同')
    await start('/task 修复\n/changed a.ts\n/changed b.ts\n/changed same.ts', 'normal', true)
    const tool = (name: string, path: string, failed = false) => {
      const callId = 'id' + session.events().length
      session.append({ type: 'tool/call', data: { turn, step: 1, callId, name, arguments: JSON.stringify({ path }) } })
      session.append({ type: 'tool/result', data: { turn, step: 1, message: {
        role: 'user', toolCallId: callId, content: 'ok', isError: failed,
      } } })
      return callId
    }
    const callId = tool('write', 'a.ts')
    for (const path of ['a.ts', '../outside']) session.append({ type: 'checkpoint/change',
      data: { callId, path: join(root, path), before: null, after: 'old' } })
    tool('read', 'a.ts')
    end('cancelled')
    await writeFile(join(root, 'a.ts'), '用户改动')
    await writeFile(join(root, 'b.ts'), '用户新增')
    const p = await start('继续', 'normal', true)
    const guard = (name: string, path: string, replaceAll = false) =>
      p!.beforeTool!({ name, arguments: JSON.stringify({ path, replaceAll }), callId: 'check' })
    expect(new Set(progress()?.protectedPaths)).toEqual(new Set(['a.ts', 'b.ts']))
    expect(taskPrompt(session.events())).toContain('暂停期间文件发生变化')
    expect(guard('write', 'same.ts')).toBeUndefined()
    expect(guard('delete', './b.ts')).toContain('精确')
    expect(guard('edit', 'a.ts')).toContain('先 read')
    tool('read', 'a.ts', true)
    expect(guard('edit', join(root, 'a.ts'))).toContain('先 read')
    tool('read', './a.ts')
    expect(guard('edit', 'a.ts', true)).toContain('精确')
    expect(guard('edit', 'a.ts')).toBeUndefined()
    expect(guard('write', 'a.ts')).toContain('精确')
    expect(p!.beforeTool!({ name: 'edit', arguments: '{}', callId: 'bad' })).toBeUndefined()
    await p!.requestNextStep(1)
    expect(progress()?.warnings).toContain('暂停期间的文件变化尚未核对：b.ts')
    end()
    const next = await start('/continue-task', 'normal', true)
    tool('read', 'a.ts')
    tool('read', 'b.ts')
    await next!.requestNextStep(2)
    expect(progress()?.warnings).toEqual([])
  })

  it('直接的 Node 测试入口优先使用原命令，保留涉及前后置钩子的包管理器', async () => {
    for (const scripts of [{ test: 'node --test' }, { test: 'node --test', posttest: 'report' }]) {
      await writeFile(join(root, 'package.json'), JSON.stringify({ scripts }))
      expect(await discoverChecks(root)).toEqual([scripts.posttest ? 'npm test' : 'node --test'])
    }
  })

  it.each([
    ['找不到 npm 后直接测试', 'missing', 'passed'],
    ['未命中只读探测不影响后续完整验证', 'read', 'passed'],
    ['实际测试失败不能替代', 'assertion', 'failed'],
    ['用户指定 npm 不得替代', 'explicit', 'failed'],
    ['包含钩子不能跳过', 'hook', 'failed'],
    ['改过清单不能替代', 'manifest', 'failed'],
    ['测试之后启动失败不能倒用旧结果', 'reverse', 'failed'],
    ['改动后旧的直接测试失效', 'stale', 'failed'],
  ])('%s', async (_, scenario, expected) => {
    const scripts = { test: 'node --test', ...(scenario === 'hook' ? { pretest: 'prepare' } : {}) }
    await writeFile(join(root, 'package.json'), JSON.stringify({ scripts }))
    const goal = scenario === 'explicit' ? '修复错误，运行 npm test' : '修复错误，完成后验证'
    const policy = await start(goal, 'normal', true)
    const record = (name: string, args: object, data: object, isError = false) => {
      const callId = String(session.events().length)
      session.append({ type: 'tool/call', data: { turn, step: 1, callId, name, arguments: JSON.stringify(args) } })
      session.append({ type: 'tool/result', data: { turn, step: 1, message: {
        role: 'user', toolCallId: callId, isError, content: JSON.stringify(data),
      } } })
    }
    if (scenario === 'read') record('read', { path: 'missing' }, {}, true)
    record('edit', { path: scenario === 'manifest' ? 'package.json' : 'main.js' }, {})
    const direct = () => record('shell', { command: 'node --test' }, { kind: 'foreground', exitCode: 0 })
    if (scenario === 'reverse') direct()
    record('shell', { command: 'npm test' }, {
      kind: 'foreground', exitCode: 1,
      stderr: scenario === 'assertion' ? 'AssertionError' : "'npm' is not recognized as an internal or external command",
    })
    if (scenario !== 'reverse') direct()
    if (scenario === 'stale') record('edit', { path: 'main.js' }, {})
    if (await policy!.requestNextStep(1)) expect(await policy!.requestNextStep(2)).toBe(false)
    expect(progress()?.status).toBe(expected)
    if (expected === 'passed') expect(progress()?.checks).toEqual([{ kind: 'commandSucceeded', command: 'node --test' }])
  })

  it('回放同一命令修复前后的退出结果，后续写入撤销绿灯', async () => {
    const p = await start('/task 修复\n/test node --test')
    for (const id of ['fail', 'edit', 'pass', 'stale']) {
      const shell = id === 'fail' || id === 'pass'
      session.append({ type: 'tool/call', data: { turn, step: 1, callId: id, name: shell ? 'shell' : 'edit',
        arguments: JSON.stringify(shell ? { command: 'node --test' } : { path: 'index.ts' }) } })
      session.append({ type: 'tool/result', data: { turn, step: 1, message: {
        role: 'user', toolCallId: id, isError: false, content: JSON.stringify({ kind: 'foreground', exitCode: id === 'fail' ? 1 : 0 }),
      } } })
      await p!.requestNextStep(1)
      expect(progress()?.regressions).toEqual(id === 'pass' ? ['node --test'] : undefined)
    }
  })
  it('按项目约定验收只采信宿主实际检查，失败不自动重复调用插件', async () => {
    for (const exitCode of [1, 0]) {
      const policy = await start('/task 按项目约定验收\n/test node --test\n/repair')
      session.append({ type: 'tool/call', data: { turn, step: 1, callId: 'c', name: 'plugin_call', arguments: '{}' } })
      session.append({ type: 'tool/result', data: {
        turn, step: 1, message: { role: 'user', toolCallId: 'c', content: '我已通过', isError: false },
        meta: { pluginChecks: [{ root, command: 'node --test', exitCode, report: { empty: false, files: [] } }] },
      } })
      expect(await policy!.requestNextStep(1)).toBe(false)
      expect(progress()?.status).toBe(exitCode ? 'failed' : 'passed')
      end()
    }
  })

  it('按行解析检查条件、约束和计划，保留命令中的空格', () => {
    const spec = parseTask('/task 实现需求\r\n\r\n保持兼容\n/require 不改接口\n/step 开发\n/step 验证\n/exists out\n/changed app\n/contains app | ok|done\n/within src\n/test echo "a  b"\n/repair')
    expect(spec.constraints).toEqual(['保持兼容', '不改接口'])
    expect(spec.todos.map(t => t.text)).toEqual(['开发', '验证'])
    expect(spec.checks).toEqual([
      { kind: 'fileExists', path: 'out' }, { kind: 'fileChanged', path: 'app' },
      { kind: 'fileContains', path: 'app', text: 'ok|done' }, { kind: 'changesWithin', path: 'src' },
      { kind: 'commandSucceeded', command: 'echo "a  b"' },
    ])
    expect(spec.repairOnce).toBe(true)
    for (const text of ['/task', '/task ' + 'a'.repeat(8193), '/task x\n/test', '/task x\n/contains x', '/task x\n/extra y',
      '/task x\n/within ..\\external', '/task x' + '\n/step do'.repeat(51)]) {
      expect(() => parseTask(text)).toThrow()
    }
  })

  it('普通聊天、附件、普通恢复、Router 与 Worker 均不启用任务', async () => {
    expect(taskPrompt([])).toBe('')
    expect((await start())!.beforeTool).toBeDefined()
    await start([{ type: 'image', data: 'x', mediaType: 'image/png' }])
    expect(await start()).toBeUndefined()
    await start([{ type: 'text', text: '只读分析' }])
    expect((await start())!.beforeTool).toBeDefined()
    expect(await start('/task 假任务', 'worker')).toBeUndefined()
    expect(await start('/task 假任务', 'router')).toBeUndefined()
    expect(await start([{ type: 'image', data: 'x', mediaType: 'image/png' }])).toBeUndefined()
    expect((await start('你好'))!.beforeTool!({ name: 'write', arguments: '{}', callId: 'x' })).toContain('只读')
    end('cancelled')
    expect((await start())!.beforeTool).toBeDefined()
    end('cancelled')
    await start('一段文字')
    end('cancelled')
    expect(await start()).toBeUndefined()
  })

  it('无可继续的任务、缺少目标或已通过时不调用模型', async () => {
    const invalid = await start('/continue-task')
    expect(invalid!.stopBeforeStep(1)).toBe(true)
    expect(await invalid!.requestNextStep(1)).toBe(false)
    expect(progress()?.status).toBe('blocked')
    end()
    expect((await start('/continue-task'))!.stopBeforeStep(1)).toBe(true)
    end()
    await writeFile(join(root, 'ok'), '')
    const ok = await start('/task 检查\n/exists ok')
    await ok!.requestNextStep(1)
    end()
    expect(progress()?.status).toBe('passed')
    expect(taskPrompt(session.events())).toBe('')
    expect((await start('/continue-task'))!.stopBeforeStep(1)).toBe(true)
  })

  it('按原始事件恢复中断的任务、步骤与补充要求，回退后不显示撤回任务', async () => {
    await start('/task 构建\n/step 写代码\n/require 不发布')
    session.append({ type: 'todo/write', data: { todos: [{ id: '1', text: '写代码', status: 'in-progress' }] } })
    end('cancelled')
    expect(progress()?.status).toBe('interrupted')
    const next = await start()
    expect(progress()?.todos[0]?.status).toBe('in-progress')
    expect(taskPrompt(session.events())).toContain('不发布')
    await next!.requestNextStep(1)
    end()
    const prior = session.length
    await start('/continue-task 补充测试')
    expect(progress()?.constraints).toEqual(['不发布', '补充测试'])
    end()
    session.append({ type: 'session/rewound', data: { toSeq: prior, discarded: 4, restoredPaths: [], removedPaths: [], unrestoredPaths: [] },
      surfaceOp: { op: 'replace', start: 1, end: 2 } })
    expect(progress()?.turn).toBe(2)
    expect(progress()?.constraints).toEqual(['不发布'])
    await start('新话题')
    expect(progress()).toBeUndefined()
  })

  it('插话、计划被替换和未完成步骤不能被文件存在性掩盖', async () => {
    await writeFile(join(root, 'ok'), 'exists')
    const policy = await start('/task 生成报告\n/exists ok\n/step 审查\n/repair')
    session.append({ type: 'user/message', data: { role: 'user', content: '另加要求' } })
    session.append({ type: 'todo/write', data: { todos: [{ id: '2', text: '其他工作', status: 'pending' }] } })
    expect(taskPrompt(session.events())).toContain('原定步骤')
    expect(taskPrompt(session.events())).toContain('用 todo_write 更新计划')
    expect(taskPrompt(session.events())).not.toContain('按独立交付目标计步')
    expect(await policy!.requestNextStep(1)).toBe(false)
    expect(progress()?.status).toBe('unverified')
    expect(progress()?.warnings).toHaveLength(3)
  })

  it('不接受重排或折叠重名步骤的快照，继续时保持原计划，不泄漏到聊天', async () => {
    await start('hello')
    const todos = [{ id: 'a', text: '测试', status: 'done' }] as const
    session.append({ type: 'todo/write', data: { todos } })
    expect(deriveChatTodos(session.events())).toEqual(todos)
    end()
    const task = await start('/task 发布前检查\n/step 测试\n/step 构建\n/step 测试')
    session.append({ type: 'todo/write', data: { todos } })
    await task!.requestNextStep(1)
    end()
    await start('/continue-task')
    expect(progress()?.todos.map(t => t.text)).toEqual(['测试', '构建', '测试'])
    end('cancelled')
    await start('新话题')
    expect(deriveChatTodos(session.events())).toEqual([])
  })

  it('无法完整追踪的工具、越界和审批拒绝不自动补做', async () => {
    const policy = await start('/task 修改\n/within src\n/exists missing\n/repair')
    session.append({ type: 'tool/call', data: { turn, step: 1, callId: '1', name: 'shell', arguments: '{}' } })
    expect(await policy!.requestNextStep(1)).toBe(false)
    expect(progress()?.warnings).toHaveLength(1)
    end()
    const blocked = await start('/task 写入\n/exists ok\n/repair')
    session.append({ type: 'approval/decided', data: { callId: '2', result: 'rejected', decidedAt: 1, decidedBy: 'human' } })
    expect(await blocked!.requestNextStep(1)).toBe(false)
    expect(progress()?.status).toBe('blocked')
    end()
    const scoped = await start('/task 改动\n/within src\n/exists missing\n/repair')
    expect(await scoped!.requestNextStep(1)).toBe(false)
    end()
    const steered = await start('/task 检查\n/exists missing\n/repair')
    session.append({ type: 'user/message', data: { role: 'user', content: '先等等' } })
    expect(await steered!.requestNextStep(1)).toBe(false)
  })

  it('修复预算在六个额外步骤后耗尽，后续手动继续不能再领一次', async () => {
    const policy = await start([{ type: 'text', text: '/task 交付\n/exists out\n/repair' }])
    expect(policy!.stopBeforeStep(1)).toBe(false)
    expect(await policy!.requestNextStep(2)).toBe(true)
    expect(taskPrompt(session.events())).toContain('上次未通过')
    expect(policy!.stopBeforeStep(8)).toBe(false)
    expect(policy!.stopBeforeStep(9)).toBe(true)
    expect(progress()?.status).toBe('blocked')
    end()
    const continued = await start('/continue-task')
    expect(await continued!.requestNextStep(1)).toBe(false)
    expect(progress()?.repairs).toBe(1)
    end()
    await start('/task 新任务')
    expect(progress()?.repairs).toBe(0)
  })

  it('区分局部约束、全局只读和先分析再修复', async () => {
    const tests = await start('只运行测试')
    expect(tests!.beforeTool!({ name: 'shell', callId: 'bad', arguments: '{"command":"pnpm test && echo x"}' })).toContain('只读')
    expect(tests!.beforeTool!({ name: 'shell', callId: 'empty', arguments: '{}' })).toContain('只读')
    expect(tests!.beforeTool!({ name: 'edit', callId: 'a', arguments: '{}' })).toContain('只读')
    end()
    await start('帮我看看原因并修复，不要修改接口')
    expect(progress()?.automatic).toBe(true)
    end()
    const policy = await start('只读分析，先不要改代码')
    expect(policy!.beforeTool!({ name: 'shell', callId: 's', arguments: '{}' })).toContain('只读')
    expect(progress()).toBeUndefined()
  })

  it('确认只接续最近的方案，不会从咨询或危险操作推断授权', async () => {
    const check = await start('继续')
    expect(check!.stopBeforeStep(1)).toBe(false)
    expect(await check!.requestNextStep(1)).toBe(false)
    end()
    const other = await start('了解一下')
    expect(await other!.requestNextStep(1)).toBe(false)
    end()
    await start('开始吧')
    expect(progress()).toBeUndefined()
    end()
    await start('给我发布方案')
    end()
    await start('可以，开始吧')
    expect(progress()).toBeUndefined()
    end()
    await start([{ type: 'image', data: 'x', mediaType: 'image/png' }])
    end()
    await start('开始吧')
    end()
    await start([{ type: 'text', text: '请分析登录修复方案' }])
    end()
    const policy = await start('可以，开始吧')
    expect(progress()).toMatchObject({ goal: '请分析登录修复方案', automatic: true })
    await policy!.requestNextStep(1)
    expect(progress()?.status).toBe('unverified')
    end()
    await start('新话题')
    expect(progress()).toBeUndefined()
  })

  it('自然语言任务识别不授予写权限，插话要求停止修改后拦截后续工具', async () => {
    const policy = await start('修改按钮颜色')
    const tool = (name: string) => policy!.beforeTool!({ name, callId: 'x', arguments: '{}' })
    expect(tool('edit')).toBeUndefined()
    session.append({ type: 'user/message', data: { role: 'user', content: '先不要修改' } })
    expect(tool('edit')).toContain('只读')
    expect(tool('read')).toBeUndefined()
    await policy!.requestNextStep(1)
    expect(progress()?.status).toBe('unverified')
  })

  it('验收过程中取消时不产生通过或补做结论', async () => {
    const policy = await start('/task 交付\n/exists out\n/repair')
    controller.abort()
    expect(await policy!.requestNextStep(1)).toBe(false)
    expect(session.events().some(e => e.type === 'task/evaluated')).toBe(false)
  })
})

describe('真实评测中的意图边界', () => {
  it('实现判断条件属于任务，独立咨询和只读要求仍拦截写入', async () => {
    await start('修改 dates.ts，实现函数判断日期是否为有效日期。运行 pnpm test。')
    expect(progress()).toMatchObject({ automatic: true, checks: [{ path: 'dates.ts' }, { command: 'pnpm test' }] })
    end()
    for (const text of ['修改日期逻辑是否有必要？', '判断这个日期是否有效？', '只分析，判断日期是否有效']) {
      const p = await start(text)
      expect(progress()).toBeUndefined()
      expect(p!.beforeTool!({ name: 'write', arguments: '{}', callId: 'deny' })).toContain('只读')
      end()
    }
  })

  it('文件中的函数说明合并展示，不能吞掉独立文件目标', async () => {
    await start('修改 color.ts，实现函数 parse。将颜色转换为三个数字。更新 README.md。')
    expect(progress()?.deliverables).toHaveLength(2)
    expect(progress()?.checks).toMatchObject([{ path: 'color.ts' }, { path: 'README.md' }])
  })
})

describe('执行过程复核', () => {
  it('先展示计划阶段，执行和验证阶段由工具调用派生', async () => {
    await start('/task 修改页面\n/test pnpm run build')
    expect(progress()?.phase).toBe('planning')
    session.append({ type: 'tool/call', data: { turn, step: 1, callId: 'a', name: 'edit', arguments: '{}' } })
    expect(progress()?.phase).toBe('executing')
    session.append({ type: 'tool/call', data: { turn, step: 2, callId: 'b', name: 'shell', arguments: '{"command":"pnpm run build"}' } })
    expect(progress()?.phase).toBe('verifying')
  })

  it('仅运行测试时不放行构建或文件修改', async () => {
    const policy = await start('只运行测试')
    expect(policy!.beforeTool!({ name: 'shell', arguments: '{"command":"npm run build"}', callId: 'a' })).toContain('只读')
  })

  it('无用量时停止预算任务，未配置预算的任务仍可运行', async () => {
    const p = await start('/task 调查\n/budget 60 1000')
    session.append({ type: 'assistant/message', data: { turn, step: 1, message: { role: 'assistant', content: [] } } })
    expect(p!.stopBeforeStep(2)).toBe(true)
    expect(progress()?.usage?.incomplete).toBe(true)
  })

  it('支持自然语言承接，不会将只读请求升级为执行权限', async () => {
    await start('请分析修复方案')
    end()
    await start('那就按你说的做')
    expect(progress()?.goal).toBe('请分析修复方案')
    end()
    const p = await start('先别改，只给方案')
    expect(p!.beforeTool!({ name: 'write', arguments: '{}', callId: 'deny' })).toContain('只读')
    expect(progress()).toBeUndefined()
  })
})

describe('多模块项目检查', () => {
  const moduleTests = async (root: string, paths: string[]) => (await modulePlan(root, paths)).checks
  const missingModuleTests = async (root: string, paths: string[], commands: string[]) => (await modulePlan(root, paths, commands)).missing
  const dir = 'apps/api'
  const file = 'apps/api/src/index.ts'
  const manifest = 'apps/api/package.json'
  const pkg = JSON.stringify({ scripts: { test: 'internal-script-content' } })
  beforeEach(async () => {
    await mkdir(join(root, dir, 'src'), { recursive: true })
    await writeFile(join(root, manifest), pkg)
  })

  it('仅可信项目根据文件目标推荐测试，脚本正文不进入提示', async () => {
    await start('修改 ' + file)
    expect(taskPrompt(session.events())).not.toContain('npm --prefix')
    end()
    await start('修改 ' + file, 'normal', true)
    expect(taskPrompt(session.events())).toContain('npm --prefix apps/api test')
    expect(taskPrompt(session.events())).not.toContain('internal-script-content')
    end()
    const manual = await start('/task 查看清单\n/exists ' + manifest, 'normal', true)
    expect(taskPrompt(session.events())).not.toContain('npm --prefix')
    expect(await manual!.requestNextStep(1)).toBe(false)
    expect(progress()?.status).toBe('passed')
  })

  it('优先使用模块声明、独立锁文件，再参考仓库锁文件，按包去重', async () => {
    const commands = async () => [...(await moduleTests(root, [join(root, file), file, 'apps/api/index.ts'])).values()]
    await writeFile(join(root, 'yarn.lock'), '')
    expect(await commands()).toEqual(['yarn --cwd apps/api test'])
    await writeFile(join(root, 'pnpm-lock.yaml'), '')
    expect(await commands()).toEqual(['pnpm --dir apps/api test'])
    for (const [lock, prefix] of [['package-lock.json', 'npm --prefix'], ['yarn.lock', 'yarn --cwd'], ['pnpm-lock.yaml', 'pnpm --dir']] as const) {
      await writeFile(join(root, dir, lock), '')
      expect(await commands()).toEqual([prefix + ' apps/api test'])
      expect(isTaskCheckCommand(prefix + ' apps/api test')).toBe(true)
    }
    await writeFile(join(root, manifest), JSON.stringify({ packageManager: 'npm@10', scripts: { test: 'jest' } }))
    expect(await commands()).toEqual(['npm --prefix apps/api test'])
  })

  it('越界、依赖目录、过深和含命令字符的路径不生成建议，异常子包不回退到父包', async () => {
    for (const suffix of ['../x', '--flag', 'api;echo', 'a/../b']) {
      expect(isTaskCheckCommand('npm --prefix ' + suffix + ' test')).toBe(false)
    }
    expect(isTaskCheckCommand('pnpm --dir apps/api test && echo ok')).toBe(false)
    for (const bad of ['{', '{}', '{"scripts":{"test":"no test specified"}}', 'x'.repeat(2 * 1024 * 1024 + 1)]) {
      await writeFile(join(root, dir, 'src', 'package.json'), bad)
      expect(await moduleTests(root, [file, '../other/x', dir + '/node_modules/p/x', dir + '/a;echo/x',
        dir + '/a'.repeat(12) + '/x'])).toEqual(new Map())
    }
  })

  it('子包缺少独立测试时，只对已知的根 Vitest 命令推荐包目录过滤', async () => {
    await writeFile(join(root, manifest), '{"name":"@example/api"}')
    expect(await moduleTests(root, [file])).toEqual(new Map())
    await writeFile(join(root, 'package.json'), '{"scripts":{"test":"node custom.js"}}')
    expect(await moduleTests(root, [file])).toEqual(new Map())
    await writeFile(join(root, 'package.json'), '{"scripts":{"test":"vitest run"}}')
    await writeFile(join(root, dir, 'src', 'index.test.ts'), '')
    expect((await moduleTests(root, [file])).get(dir)).toBe('npm test -- apps/api/')
    await writeFile(join(root, 'pnpm-lock.yaml'), '')
    const cmd = 'pnpm test apps/api/'
    expect(isTaskCheckCommand(cmd)).toBe(true)
    expect((await missingModuleTests(root, [file], ['pnpm test apps/other/'])).get(dir)).toBe(cmd)
    expect((await missingModuleTests(root, [file], [cmd])).has(dir)).toBe(true)
    expect((await modulePlan(root, [file], [cmd], new Map([[cmd, new Set(['apps/api/src/index.test.ts'])]]))).missing.size).toBe(0)
  })

  it('父包与子包各自验收，根级结果、越界参数和选项不冒充模块结果', async () => {
    await writeFile(join(root, 'apps', 'package.json'), pkg)
    const paths = ['apps/index.ts', file]
    const missing = async (...commands: string[]) => [...(await missingModuleTests(root, paths, commands)).keys()]
    expect(await missing('npm test', 'node --test ../apps/api/file', 'node --test --test-name-pattern apps/api/file')).toEqual(['apps', dir])
    expect(await missing('node --test ./apps/api/src/index.test.ts')).toEqual(['apps'])
    expect(await missing('npm --prefix apps test', 'pnpm --dir apps/api test')).toEqual([])
  })

  it.each(['只运行 npm test', '运行 npm test'])('用户指定%s，不能擅自补跑其他包', async instruction => {
    const policy = await start('修改 ' + file + '，' + instruction, 'normal', true)
    await writeFile(join(root, file), 'ok')
    session.append({ type: 'tool/call', data: { turn, step: 1, callId: 'w', name: 'write', arguments: JSON.stringify({ path: file }) } })
    session.append({ type: 'tool/result', data: { turn, step: 1, message: { role: 'user', toolCallId: 'w', content: 'ok', isError: false } } })
    session.append({ type: 'tool/call', data: { turn, step: 2, callId: 's', name: 'shell', arguments: '{"command":"npm test"}' } })
    session.append({ type: 'tool/result', data: { turn, step: 2, message: { role: 'user', toolCallId: 's', content: '{"kind":"foreground","exitCode":0}', isError: false } } })
    expect(await policy!.requestNextStep(2)).toBe(false)
    expect(progress()?.status).toBe('unverified')
    expect(progress()?.reasons.join(' ')).toContain('apps/api')
  })
})

describe('自主任务交付', () => {
  it('并列路径保留次序和约束，调整计划与中断续跑都不丢失交付项', async () => {
    await start('先修改 src\\a.ts 和 b.ts，然后更新 README.md，然后保持 API 兼容，运行 pnpm test', 'normal', true)
    const initial = progress()!
    expect(initial.checks).toEqual([
      { kind: 'fileChanged', path: 'src/a.ts' }, { kind: 'fileChanged', path: 'b.ts' },
      { kind: 'fileChanged', path: 'README.md' }, { kind: 'commandSucceeded', command: 'pnpm test' },
    ])
    expect(initial.constraints).toEqual(['保持 API 兼容'])
    expect(initial.deliverablePlan).toEqual([{ check: 0 }, { check: 1 }, { check: 2, after: 1 }])
    expect(taskPrompt(session.events())).toContain('接在第 2 项之后')
    session.append({ type: 'todo/write', data: { todos: [{ id: '1', text: '临时改为只处理 README', status: 'done' }] } })
    end('cancelled')
    const resume = await start('继续', 'normal', true)
    expect(progress()?.deliverables).toEqual(initial.deliverables)
    expect(progress()?.deliverablePlan).toEqual(initial.deliverablePlan)
    expect(progress()?.constraints).toEqual(initial.constraints)
    await resume!.requestNextStep(1)
    expect(deriveDeliverables(progress()!).map(row => row.path)).toEqual(['src/a.ts', 'b.ts', 'README.md'])
  })

  it('重复路径、越界路径和自由文本不借用其他检查，旧版记录仍可读取', async () => {
    await start('修改 a.ts 和相关逻辑，更新 a.ts，修复 ../b.ts')
    expect(progress()?.deliverablePlan).toEqual([{ check: 0 }, {}, {}])
    expect(deriveDeliverables({ checks: [] })).toEqual([])
    expect(deriveDeliverables({ checks: [], deliverables: ['历史目标'] })[0]?.status).toBe('unverified')
  })

  it('一项文件变更和命令通过不能替代另一项独立需求的验收', async () => {
    const policy = await start('修改 a.ts，优化布局，运行 pnpm test', 'normal', true)
    await writeFile(join(root, 'a.ts'), 'ok')
    session.append({ type: 'tool/call', data: { turn, step: 1, callId: 'w', name: 'write', arguments: '{"path":"a.ts"}' } })
    session.append({ type: 'tool/result', data: { turn, step: 1, message: { role: 'user', toolCallId: 'w', content: 'ok', isError: false } } })
    session.append({ type: 'tool/call', data: { turn, step: 2, callId: 's', name: 'shell', arguments: '{"command":"pnpm test"}' } })
    session.append({ type: 'tool/result', data: { turn, step: 2, message: { role: 'user', toolCallId: 's', content: '{"kind":"foreground","exitCode":0}', isError: false } } })
    expect(await policy!.requestNextStep(2)).toBe(false)
    expect(progress()?.results?.map(r => r.status)).toEqual(['passed', 'passed'])
    expect(progress()?.status).toBe('unverified')
    expect(progress()?.reasons.join(' ')).toContain('优化布局')
    expect(deriveDeliverables(progress()!).map(row => row.status)).toEqual(['passed', 'unverified'])
  })
  it('共享包自身通过仍须确认间接依赖的应用，修正兼容性后重跑才通过', async () => {
    await writeFile(join(root, 'package.json'), JSON.stringify({ workspaces: ['packages/*'] }))
    for (const [name, dep] of [['lib', ''], ['bridge', 'lib'], ['app', 'bridge'], ['other', '']] as const) {
      const dir = join(root, 'packages', name)
      await mkdir(dir, { recursive: true })
      await writeFile(join(dir, 'package.json'), JSON.stringify({
        name, dependencies: dep ? { [dep]: 'workspace:*' } : {}, scripts: name === 'bridge' ? {} : { test: 'node --test' },
      }))
    }
    const path = 'packages/lib/value.cjs'
    await writeFile(join(root, path), 'module.exports = () => 0')
    await writeFile(join(root, 'packages/lib/value.test.cjs'), 'require("node:assert/strict").equal(require("./value.cjs")(2), 4)')
    await writeFile(join(root, 'packages/bridge/index.cjs'), 'module.exports = require("../lib/value.cjs")')
    await writeFile(join(root, 'packages/app/value.test.cjs'), 'require("node:assert/strict").equal(require("../bridge/index.cjs")(), 2)')
    const policy = await start('修复 ' + path + ' 并验证', 'normal', true)
    function record(name: string, args: object, result: object) {
      const callId = String(session.events().length)
      session.append({ type: 'tool/call', data: { turn, step: 1, callId, name, arguments: JSON.stringify(args) } })
      session.append({ type: 'tool/result', data: { turn, step: 1, message: {
        role: 'user', toolCallId: callId, isError: false, content: JSON.stringify(result),
      } } })
    }
    const test = (pkg: string, expected: number, report = true) => {
      const file = 'packages/' + pkg + '/value.test.cjs'
      const exitCode = spawnSync(process.execPath, ['--test', file], { cwd: root }).status
      expect(exitCode).toBe(expected)
      if (report) record('shell', { command: 'node --test ' + file }, { kind: 'foreground', exitCode })
    }
    test('lib', 1, false)
    await writeFile(join(root, path), 'module.exports = x => x * 2')
    record('edit', { path }, {})
    test('lib', 0)
    test('app', 1, false)
    const repair = await policy!.requestNextStep(1)
    expect(session.events().find(e => e.type === 'task/evaluated')?.data).toMatchObject({ status: 'unverified', failure: 'missing' })
    expect(repair).toBe(true)
    expect(taskPrompt(session.events())).toContain('npm --prefix packages/app test')
    expect(taskPrompt(session.events())).toContain('按独立交付目标计步')
    expect(taskPrompt(session.events())).not.toContain('按步骤推进，用 todo_write 更新计划')
    expect(taskPrompt(session.events())).not.toContain('packages/other')
    test('app', 1)
    expect(await policy!.requestNextStep(2)).toBe(false)
    expect(progress()?.status).toBe('failed')
    end()
    const resume = await start('继续', 'normal', true)
    expect(progress()?.protectedPaths).toContain(path)
    record('read', { path }, {})
    await writeFile(join(root, path), 'module.exports = (x = 1) => x * 2')
    record('edit', { path }, {})
    test('lib', 0)
    test('app', 0)
    expect(await resume!.requestNextStep(3)).toBe(false)
    expect(progress()?.status).toBe('passed')
  })

  it('多模块仓库中修改了 A，只跑 B 的绿灯不能交付 A，补跑 A 后才通过', async () => {
    for (const pkg of ['a', 'b']) {
      const dir = join(root, 'packages', pkg)
      await mkdir(dir, { recursive: true })
      await writeFile(join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }))
      await writeFile(join(dir, 'value.cjs'), 'module.exports = ' + (pkg === 'a' ? 0 : 1))
      await writeFile(join(dir, 'value.test.cjs'), 'require("node:assert/strict").equal(require("./value.cjs"), 1)')
    }
    const run = (pkg: string) => spawnSync(process.execPath, ['--test', 'packages/' + pkg + '/value.test.cjs'], { cwd: root }).status
    expect(run('a')).toBe(1)
    const policy = await start('修复返回值错误并验证', 'normal', true)
    function tool(id: string, name: string, args: object, data: object) {
      session.append({ type: 'tool/call', data: { turn, step: 1, callId: id, name, arguments: JSON.stringify(args) } })
      session.append({ type: 'tool/result', data: { turn, step: 1, message: {
        role: 'user', toolCallId: id, isError: false, content: JSON.stringify(data),
      } } })
    }
    const path = 'packages/a/value.cjs'
    await writeFile(join(root, path), 'module.exports = 1')
    tool('edit', 'edit', { path }, {})
    const check = (pkg: string) => {
      const exitCode = run(pkg)
      expect(exitCode).toBe(0)
      tool(pkg, 'shell', { command: 'node --test packages/' + pkg + '/value.test.cjs' }, { kind: 'foreground', exitCode })
    }
    check('b')
    const repair = await policy!.requestNextStep(1)
    expect(session.events().find(e => e.type === 'task/evaluated')?.data).toMatchObject({ status: 'unverified', failure: 'missing' })
    expect(repair).toBe(true)
    expect(taskPrompt(session.events())).toContain('npm --prefix packages/a test')
    check('a')
    expect(await policy!.requestNextStep(2)).toBe(false)
    expect(progress()?.status).toBe('passed')
  })
  it('将多个文件目标、约束和命令分别记录，按项给出结果', async () => {
    const policy = await start('修改 a.ts，更新 b.ts，保持接口兼容，运行 pnpm test')
    expect(progress()).toMatchObject({
      constraints: ['保持接口兼容'],
      checks: [{ path: 'a.ts' }, { path: 'b.ts' }, { command: 'pnpm test' }],
    })
    await policy!.requestNextStep(1)
    expect(progress()).toMatchObject({ status: 'failed', failure: 'missing',
      results: [{ status: 'unverified' }, { status: 'unverified' }, { status: 'failed' }] })
  })

  it('完成后验证不构成额外交付项，检查脚本可取证但不扩张仅测试权限', async () => {
    await writeFile(join(root, 'package.json'), JSON.stringify({ scripts: { verify: 'custom', check: 'local' } }))
    expect(await discoverChecks(root)).toEqual(['npm run verify', 'npm run check'])
    await start('修复丢失标记的问题，自行定位相关模块和测试入口，完成后验证。运行 node --test 并确认结果。')
    expect(progress()?.deliverables).toEqual(['修复丢失标记的问题'])
    expect(progress()?.checks).toEqual([{ kind: 'commandSucceeded', command: 'node --test' }])
    end()
    const tests = await start('只运行测试')
    for (const command of ['npm run verify', 'node scripts/check.mjs']) {
      expect(isTaskCheckCommand(command)).toBe(true)
      expect(tests!.beforeTool!({ name: 'shell', callId: 'check', arguments: JSON.stringify({ command }) })).toContain('只读')
    }
    for (const cmd of ['npm run verify && echo ok', 'node scripts/../check.mjs', 'node scripts/release.mjs']) {
      expect(isTaskCheckCommand(cmd)).toBe(false)
    }
  })

  it('不从配置中复制或执行脚本内容', async () => {
    await writeFile(join(root, 'package.json'), JSON.stringify({ scripts: { test: 'echo secret', build: 'build', pretest: 'echo hi' } }))
    await writeFile(join(root, 'pnpm-lock.yaml'), '')
    await writeFile(join(root, 'go.mod'), '')
    expect(await discoverChecks(root)).toEqual(['pnpm test', 'pnpm run build', 'go test ./...'])
  })

  it('仅显式恢复可以越过聊天，预算沿用且不计入聊天用量', async () => {
    const answer = (input: number) => session.append({ type: 'assistant/message', data: {
      turn, step: 1, message: { role: 'assistant', content: [] }, usage: { input, output: 1 },
    } })
    const first = await start('/task 修复\n/budget 60 100 1 10 20\n/test pnpm test')
    answer(20)
    await first!.requestNextStep(1)
    end()
    await start('你好')
    answer(1000)
    end()
    await start('继续')
    expect(progress()).toBeUndefined()
    end()
    const resumed = await start('/continue-task')
    expect(resumed!.stopBeforeStep(1)).toBe(false)
    answer(80)
    expect(resumed!.beforeTool!({ name: 'write', arguments: '{}', callId: 'w' })).toContain('Token')
    expect(resumed!.stopBeforeStep(2)).toBe(true)
    expect(progress()).toMatchObject({ status: 'blocked', failure: 'budget', usage: { tokens: 102, cost: 0.00104 } })
  })

  it('费用达到上限时不会继续请求模型', async () => {
    const p = await start('/task 报告\n/budget 60 5000 0.01 10 20')
    session.append({ type: 'assistant/message', data: {
      turn, step: 1, message: { role: 'assistant', content: [] }, usage: { input: 1000, output: 0 },
    } })
    expect(p!.stopBeforeStep(2)).toBe(true)
    expect(progress()?.reasons[0]).toContain('费用')
  })

  it('相同失败没有进展时不耗尽所有修复额度', async () => {
    const policy = await start('/task 修复\n/exists missing\n/repair 3')
    expect(await policy!.requestNextStep(1)).toBe(true)
    expect(await policy!.requestNextStep(2)).toBe(false)
    expect(progress()).toMatchObject({ failure: 'stalled', repairs: 1 })
  })

  it('方案请求保持咨询模式，无法解析的命令不算验证', async () => {
    expect(intent('请制定迁移计划')).toBe('consult')
    await start('/task 验证')
    for (const args of ['{', 'null']) {
      session.append({ type: 'tool/call', data: { turn, step: 1, callId: args, name: 'shell', arguments: args } })
      expect(progress()?.phase).toBe('executing')
    }
  })

  it('验收时预算用尽会阻止补做', async () => {
    expect(budgetReason({ tokens: 0, elapsedMs: 1000, incomplete: false }, { seconds: 1, tokens: 10 })).toContain('时间')
    const policy = await start('/task 修复\n/budget 60 10\n/repair')
    session.append({ type: 'assistant/message', data: {
      turn, step: 1, message: { role: 'assistant', content: [] }, usage: { input: 9, output: 1 },
    } })
    expect(await policy!.requestNextStep(1)).toBe(false)
    expect(progress()).toMatchObject({ status: 'blocked', failure: 'budget' })
  })

  it('多项目探测兼容无效配置，提示未独立验收的交付项', async () => {
    for (const file of ['Cargo.toml', 'pytest.ini', 'package.json']) await writeFile(join(root, file), '')
    expect(await discoverChecks(root)).toEqual(['cargo test', 'python -m pytest'])
    await writeFile(join(root, 'package.json'), JSON.stringify({ scripts: { test: 'vitest' } }))
    await writeFile(join(root, 'yarn.lock'), '')
    expect(await discoverChecks(root)).toContain('yarn test')
    const policy = await start('修改 a.ts，优化布局')
    await policy!.requestNextStep(1)
    expect(progress()?.warnings).toContain('部分交付项缺少独立检查，请逐项核对')
  })

  it.each([true, false])('读取 npm 建议，缺验证时补做前重新检查信任状态 %s', async trusted => {
    await writeFile(join(root, 'package.json'), JSON.stringify({ scripts: { test: 'vitest' } }))
    let allowed = true
    session.append({ type: 'turn/start', data: { turn: ++turn } })
    session.append({ type: 'user/message', data: { role: 'user', content: '修改 a.ts，验证功能' } })
    const p = await createTaskPolicy(() => root, () => allowed)({ session, turn, resumedFrom: undefined, sessionId: 'test', role: 'normal', signal: controller.signal })
    expect(taskPrompt(session.events())).toContain('npm test')
    await writeFile(join(root, 'a.ts'), 'ok')
    session.append({ type: 'tool/call', data: { turn, step: 1, callId: 'w', name: 'write', arguments: '{"path":"a.ts"}' } })
    session.append({ type: 'tool/result', data: { turn, step: 1, message: { role: 'user', toolCallId: 'w', content: 'ok', isError: false } } })
    allowed = trusted
    expect(await p!.requestNextStep(1)).toBe(trusted)
    if (!trusted) return
    const tool = (name: string) => p!.beforeTool!({ name, callId: 'x', arguments: '{"command":"echo hi"}' })
    expect(tool('shell')).toContain('测试命令')
    expect(tool('delete')).toContain('禁止')
    expect(tool('read')).toBeUndefined()
  })

  it('预算进入任务提示，重复预算被拒绝', async () => {
    const goal = '/task 修改\n/budget 60 100'
    expect(() => parseTask(goal + '\n/budget 60 100')).toThrow('只能声明一次')
    await start(goal)
    expect(taskPrompt(session.events())).toContain('任务预算')
  })

  it('兼容没有交付项和建议的旧版自动任务', async () => {
    session.append({ type: 'turn/start', data: { turn: ++turn } })
    session.append({ type: 'task/started', data: {
      turn, originTurn: turn, automatic: true, goal: '修改文件', checks: [], baseline: [], todos: [], constraints: [], repairOnce: true,
    } })
    end('cancelled')
    const p = await start('/continue-task')
    expect(await p!.requestNextStep(1)).toBe(false)
    expect(progress()?.status).toBe('unverified')
  })

  it.each(['', '\n/exists b'])('文件检查进行中取消，后续有无检查都不写入结论 %s', async extra => {
    const p = await start('/task 验证\n/exists a' + extra)
    const pending = p!.requestNextStep(1)
    controller.abort()
    expect(await pending).toBe(false)
    expect(progress()?.status).toBe('running')
  })

  it.each(['/budget 60 100 1 0 0', '/repair 4', '/repair 0', '/budget 0 10', '/budget 60 100 -1 0 0', '/budget 60 10 20'])('拒绝错误参数 %s', line => {
    expect(() => parseTask('/task 修改\n' + line)).toThrow()
  })
})

it('结果未知时普通继续不能自动重复外部操作，仍可读取并由用户另行发起', async () => {
  const execute = { name: 'shell', callId: 'c', arguments: '{"command":"publish"}' }
  const p = await start('/task 发布')
  session.append({ type: 'tool/call', data: { turn, step: 1, ...execute } })
  session.append({ type: 'tool/result', data: { turn, step: 1, meta: { uncertain: true },
    message: { role: 'user', toolCallId: 'c', content: 'timeout', isError: true } } })
  expect(p!.beforeTool!(execute)).toContain('副作用')
  end('cancelled')
  const next = await start('继续')
  expect(next!.beforeTool!(execute)).toContain('副作用')
  expect(next!.beforeTool!({ ...execute, name: 'read' })).toBeUndefined()
  end()
  expect((await start('/task 重新发布'))!.beforeTool!(execute)).toBeUndefined()
})
