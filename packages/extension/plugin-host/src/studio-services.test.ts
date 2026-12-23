import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { normalizePath } from '@lcode/util'
import { parsePluginManifest, PLUGIN_MANIFEST_SCHEMA } from '@lcode/plugin-manifest'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { StudioHost, type StudioIO } from './studio.ts'

const spec = { service: 'demo.report', version: 1, method: 'run', mode: 'query', input: {}, output: { text: 'string' } }
const main = { id: 'demo.consumer', version: '1.0.0' }
const peer = { id: 'demo.provider', version: '1.0.0' }
const action = 'function* action() { const r = yield { op:"service", service:"demo.report", method:"run", input:{} }; return r ? r.text : "none" }'
const service = 'function* service(ctx) { return { text: JSON.stringify(ctx) } }'
const permission = { spawn: { allow: ['node --test'] } }
const check = { ...spec, mode: 'check' }
const checking = 'function* service() { yield {op:"check",value:"node --test"}; return { text:"done" } }'
let home: string
let host: StudioHost

beforeEach(async () => {
  home = normalizePath(await mkdtemp(join(tmpdir(), 'lcode-services-')))
  host = new StudioHost(home)
})
afterEach(async () => {
  vi.restoreAllMocks()
  host.close()
  await rm(home, { recursive: true, force: true, maxRetries: 3 })
})

async function install(ref: typeof main, studio: object, source: string, permissions = {}) {
  const entryPath = normalizePath(join(home, ref.id + '.js'))
  await writeFile(entryPath, source)
  const manifest = parsePluginManifest({ $schema: PLUGIN_MANIFEST_SCHEMA, ...ref, name: ref.id,
    entry: './index.js', engines: { lcode: '>=0.1.6' }, permissions, contributes: { studio: { sdk: 2, ...studio } } })
  host.commit(await host.prepare({ manifest, entryPath }))
}
const consumer = (requires: object[], mode = 'query', permissions = {}, source = action) =>
  install(main, { requires, grants: ['usage'], actions: [{ name: 'start', mode, description: '读取服务' }] }, source, permissions)
const invoke = (mode: 'query' | 'check' = 'query', io: StudioIO = async () => { throw Error('不应执行 IO') }) =>
  host.invoke(main, mode, 'start', 'private input', [{ model: 'private', input: 1, cached: 0, output: 0, missing: 0 }], io, new AbortController().signal)

describe('SDK 2 服务契约', () => {
  it('后台授权固定服务源码，调用预算覆盖子服务，不能通过宿主写存储或发请求', async () => {
    await install(peer, { provides: [check] }, checking, permission)
    await consumer([check], 'check', permission)
    const io = vi.fn(async () => true)
    const plan = host.automationPlan(main, 'start')
    expect(plan.plugins).toEqual(['demo.consumer@1.0.0','demo.provider@1.0.0'])
    const run = (charge: (line: string) => void) =>
      host.automate(main, 'start', '', plan.fingerprint, io, new AbortController().signal, charge)
    await expect(run(line => { if (line === 'check') throw Error('预算耗尽') })).rejects.toThrow('预算耗尽')
    expect(io).not.toHaveBeenCalled()
    const calls: string[] = []
    expect(await run(line => calls.push(line))).toBe('done')
    expect(calls).toEqual(['demo.report/run','check'])
    expect(io).toHaveBeenCalledTimes(1)
    await install(peer, { provides: [check] }, checking + '\n// changed', permission)
    await expect(run(()=>{})).rejects.toThrow('变化')
    for (const op of ['model','save','notify','fetch','read']) {
      await consumer([], 'check', {}, 'function* action(){yield {op:"'+op+'",value:"hello"}}')
      const fresh = host.automationPlan(main,'start')
      await expect(host.automate(main,'start','',fresh.fingerprint,io,new AbortController().signal,()=>{})).rejects.toThrow()
    }
    expect(io).toHaveBeenCalledTimes(1)
  })

  it('缺失可选项可降级，升级后重新核对版本，调用不泄漏私有上下文', async () => {
    await consumer([{ ...spec, optional: true }])
    expect(await invoke()).toBe('none')
    await expect(install(peer, { provides: [spec] }, 'function render(){}')).rejects.toThrow('service')
    await install(peer, { provides: [spec], grants: ['usage', 'storage'] }, service)
    const data = JSON.parse(await invoke())
    expect(data).toMatchObject({ slot: 'service', config: {}, usage: [], storage: {} })
    expect(data.input).toBeUndefined()
    await install({ ...peer, version: '1.1.0' }, { provides: [{ ...spec, version: 2 }] }, service)
    await expect(invoke()).rejects.toThrow('不兼容')
    await install(peer, { provides: [spec] }, service)
    expect(JSON.parse(await invoke()).slot).toBe('service')
  })

  it('拒绝未声明方法、字段越界与不符合契约的输出', async () => {
    await install(peer, { provides: [spec] }, 'function* service(){return {text:42}}')
    await consumer([])
    await expect(invoke()).rejects.toThrow('未声明')
    await consumer([spec], 'query', {}, action.replace('input:{}', 'input:{other:true}'))
    await expect(invoke()).rejects.toThrow('输入')
    await consumer([spec])
    await expect(invoke()).rejects.toThrow('输出')
    await install(peer, { provides: [spec] }, 'function* service(){return {text:"a".repeat(70000)}}')
    await expect(invoke()).rejects.toThrow('过大')
  })

  it('循环、超深依赖可诊断，不影响无关动作', async () => {
    const other = { ...spec, service: 'demo.other' }
    await install(peer, { provides: [spec], requires: [other] }, service)
    await install(main, { provides: [other], requires: [spec] }, service)
    expect(host.services(main).requires[0]?.error).toContain('循环依赖')
    await consumer([spec])
    for (let i = 0; i < 5; i++) {
      await install({ ...peer, id: 'p.' + i }, { provides: [{ ...spec, service: 'api.' + i }],
        requires: i === 4 ? [] : [{ ...spec, service: 'api.' + (i + 1) }] }, service)
    }
    await consumer([{ ...spec, service: 'api.0' }])
    expect(host.actions()[0]?.unavailable).toContain('4 层')
    await consumer([], 'query', {}, 'function* action(){return "ok"}')
    expect(await invoke()).toBe('ok')
  })

  it('只读不能请求检查，提供方和消费者的权限取交集，拒绝授权即停', async () => {
    const io = vi.fn(async () => { throw Error('拒绝授权') })
    await install(peer, { provides: [check] }, checking, permission)
    await consumer([check], 'query', permission)
    await expect(invoke('query', io)).rejects.toThrow('查询不能')
    await consumer([check], 'check')
    await expect(invoke('check', io)).rejects.toThrow('未授权')
    await consumer([check], 'check', permission)
    await install(peer, { provides: [check] }, checking)
    await expect(invoke('check', io)).rejects.toThrow('未授权')
    expect(io).not.toHaveBeenCalled()
    await install(peer, { provides: [check] }, checking, permission)
    await expect(invoke('check', io)).rejects.toThrow('拒绝授权')
    expect(io).toHaveBeenCalledTimes(1)
    expect(host.services(main).last?.[0]).toContain('未完成')
  })

  it('在检查期间停用提供方会中止整个调用，迟到的结果不能触发第二次操作', async () => {
    await consumer([check], 'check', permission)
    await install(peer, { provides: [check] }, checking.replace('return {', 'yield {op:"check",value:"node --test"}; return {'), permission)
    let released!: () => void
    const wait = new Promise<void>(resolve => { released = resolve })
    const io = vi.fn(async (_effect, signal: AbortSignal, path: string[]) => {
      expect(path).toEqual(['demo.consumer@1.0.0', 'demo.provider@1.0.0'])
      host.stop(peer)
      expect(signal.aborted).toBe(true)
      await wait
    })
    await expect(invoke('check', io)).rejects.toThrow('取消')
    released()
    expect(io).toHaveBeenCalledOnce()
    expect(host.actions()[0]?.unavailable).toContain('缺少提供方')
  })

  it('服务超时会停止等待，子调用共享总操作预算', async () => {
    await consumer([check], 'check', permission)
    await install(peer, { provides: [check] }, checking, permission)
    const timeout = AbortSignal.timeout.bind(AbortSignal)
    const mock = vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => timeout(15))
    await expect(invoke('check', async () => new Promise<never>(() => {}))).rejects.toThrow('超时')
    mock.mockRestore()
    await install(peer, { provides: [check] }, checking.replace('yield', 'for(let i=0;i<11;i++)yield'), permission)
    await consumer([check], 'check', permission, action.replace('const r = yield','let r;for(let i=0;i<4;i++)r = yield'))
    const io = vi.fn(async () => true)
    await expect(invoke('check', io)).rejects.toThrow('操作总数超限')
    expect(io.mock.calls.length).toBeLessThan(32)
  })
})
