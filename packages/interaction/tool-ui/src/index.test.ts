import { describe, expect, it, vi } from 'vitest'
import { createUiRunner, parsePlan, type Driver } from './index.ts'

const target = 'http://127.0.0.1:5173/'
const observe = { op: 'observe' }
const check = { op: 'assert', target: 'Saved' }
const plan = { target, steps: [observe, check] }

function setup() {
  const cancel = new AbortController()
  const request = { signal: cancel.signal, sessionId: 's', callId: 'c' }
  const step = vi.fn<Driver['step']>().mockResolvedValue({ items: ['untrusted'], match: true })
  const close = vi.fn(async () => {})
  const browser = vi.fn(async () => ({ step, close }))
  const access = vi.fn(() => ({ root:'test', trustedAt:1, full:false }))
  const approve = vi.fn(async () => true)
  const runner = createUiRunner({ access, approve, drivers: { browser } })
  return { cancel, request, step, close, browser, access, approve, ...runner }
}
describe('UI scope and evidence', () => {
  it.each(['file:///C:/app.exe','http://127.0.0.1','http://example.com:4000','http://localhost:3000@x/',
    'http://localhost:3000/?token=x','http://localhost:3000/#access','../app.exe','C:/app.exe','//share/x.exe','app.exe -cmd','app.exe:ads'])('rejects %s', name => {
    expect(() => parsePlan({target:name,steps:[observe]})).toThrow()
  })
  it.each([{op:'eval'}, {op:'press',target:'x',value:'Alt+Tab'}, {op:'fill',target:'密码',value:'x'},
    {op:'click',target:'x',script:'alert(1)'}, {op:'click',target:'\u202eX'}, {op:'click',target:'x\n2. something'}])('rejects unsupported input', step => {
    expect(() => parsePlan({ target, steps:[step] })).toThrow()
  })
  it('requires fresh authority even after approval', async () => {
    const a = setup()
    a.approve.mockResolvedValueOnce(false)
    await expect(a.run(plan,a.request)).rejects.toThrow('授权')
    a.access.mockReturnValueOnce({root:'test',trustedAt:0,full:false})
    await expect(a.run(plan,a.request)).rejects.toThrow('变化')
    expect(a.browser).not.toHaveBeenCalled()
  })
  it('never treats mere observation or subsequent input as proof', async () => {
    const a = setup()
    for (const steps of [[observe],[check, {op:'click',target:'again'}],[{op:'wait',target:'Saved'}]]) {
      expect((await a.run({target,steps},a.request)).proof.status).toBe('unverified')
    }
    expect((await a.run(plan,a.request)).proof.status).toBe('passed')
    expect(a.close).toHaveBeenCalledTimes(4)
  })
  it('stops on first mismatch, cancel, thrown error and disposal', async () => {
    const a = setup()
    a.step.mockResolvedValueOnce({items:[],match:false})
    expect((await a.run({target,steps:[check,observe]},a.request)).proof.status).toBe('failed')
    expect(a.step).toHaveBeenCalledTimes(1)
    a.step.mockRejectedValueOnce(Error('closed'))
    await expect(a.run(plan,a.request)).rejects.toThrow('closed')
    a.step.mockImplementationOnce(async () => { a.cancel.abort(); return {items:[]} })
    await expect(a.run(plan,a.request)).rejects.toThrow()
    expect(a.step).toHaveBeenCalledTimes(3)
    expect(a.close).toHaveBeenCalledTimes(3)
    a.dispose()
    await expect(a.run(plan,{...a.request,signal:new AbortController().signal})).rejects.toThrow()
  })
})
