import variant from '@jitl/quickjs-singlefile-cjs-release-sync'
import { newQuickJSWASMModuleFromVariant, type QuickJSContext, type QuickJSWASMModule } from 'quickjs-emscripten-core'
import { STUDIO_CONTROLS, studioCatalog, type StudioContext, type StudioEffect, type ServiceRequest, type StudioNode, type StudioValues, type StudioView } from '@lcode/plugin-sdk'

let engine: Promise<QuickJSWASMModule> | undefined
const limits = studioCatalog('').limits
const isObject = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x)
export const validKey = (k: unknown): k is string => typeof k === 'string' && /^[a-zA-Z][\w.-]{0,63}$/.test(k) && !Object.hasOwn(Object.prototype, k)
export function values(x: unknown): StudioValues {
  if (!isObject(x) || Buffer.byteLength(JSON.stringify(x)) > limits.dataBytes ||
    Object.entries(x).some(([k, v]) => !validKey(k) || !(typeof v === 'string' || typeof v === 'boolean' || Number.isFinite(v)))) {
    throw Error('插件数据只支持 64 KiB 内的字符串、布尔值和有限数值')
  }
  return x as StudioValues
}

function decode(vm: QuickJSContext, script: string): unknown {
  const start = performance.now()
  vm.runtime.setInterruptHandler(() => performance.now() - start > 100)
  const result = vm.evalCode(script, 'plugin.js', { type: 'global' })
  if (result.error) {
    // 不把 guest 对象/函数/异常句柄带出虚拟机。
    const message = result.error.consume(h => vm.getString(h))
    throw Error('插件执行失败 · ' + message.slice(0, 512))
  }
  const raw = result.value.consume(h => {
    if (vm.typeof(h) !== 'string') throw Error('插件返回值须可序列化')
    return vm.getString(h)
  })
  if (Buffer.byteLength(raw) > limits.dataBytes) throw Error('插件返回值过大')
  return JSON.parse(raw)
}

async function isolated<T>(source: string, ctx: StudioContext, run: (vm: QuickJSContext) => Promise<T>) {
  if (Buffer.byteLength(source) > limits.entryBytes) throw Error('插件脚本超过 128 KiB')
  const wasm = await (engine ??= newQuickJSWASMModuleFromVariant(variant as unknown as Parameters<typeof newQuickJSWASMModuleFromVariant>[0]))
  const vm = wasm.newContext()
  try {
    vm.runtime.setMemoryLimit(8 * 1024 * 1024)
    vm.runtime.setMaxStackSize(256 * 1024)
    decode(vm, '"use strict"; const ctx = JSON.parse(' + JSON.stringify(JSON.stringify(ctx)) + ');\n' + source + '\n"null"')
    return await run(vm)
  } finally {
    vm.dispose()
  }
}

function validateNode(item: unknown): StudioNode {
  if (!isObject(item) || !STUDIO_CONTROLS.some(k => k === item.type) || typeof item.label !== 'string' || item.label.length > 4096) throw Error('无效的界面控件或 label')
  const n = item as unknown as StudioNode
  if (n.value !== undefined) values({ value: n.value })
  if ((n.key !== undefined && !validKey(n.key)) || (n.action !== undefined && !validKey(n.action))) throw Error('控件标识无效')
  if (n.type === 'button' && !validKey(n.action)) throw Error('按钮必须声明 action')
  if (['range', 'number', 'select', 'toggle', 'input', 'media'].includes(n.type) && !validKey(n.key)) throw Error('控件缺少有效配置键')
  if (n.type === 'number' || n.type === 'range') {
    if (!Number.isFinite(n.min) || !Number.isFinite(n.max) || n.min! >= n.max! ||
      (n.step !== undefined && (!Number.isFinite(n.step) || n.step <= 0))) throw Error('无效的数字范围')
  }
  if (n.type === 'select' && (!Array.isArray(n.options) || !n.options.length || n.options.some(x => typeof x !== 'string'))) throw Error('选项须为字符串列表')
  if (n.value !== undefined && ['toggle', 'input', 'select', 'number', 'range'].includes(n.type)) validateSetting(n, n.value)
  return n
}

export function validateSetting(n: StudioNode, v: unknown) {
  if (n.type === 'toggle' && typeof v === 'boolean' ||
      n.type === 'input' && typeof v === 'string' && v.length <= 4096 ||
      n.type === 'select' && typeof v === 'string' && n.options?.includes(v) ||
      (n.type === 'range' || n.type === 'number') && typeof v === 'number' && v >= n.min! && v <= n.max!) return
  throw Error('插件配置值不符合控件约束')
}

export async function renderStudio(source: string, ctx: StudioContext): Promise<StudioView> {
  return isolated(source, ctx, async vm => {
    const out = decode(vm, 'JSON.stringify(render(ctx))')
    if (!isObject(out) || !Array.isArray(out.nodes) || out.nodes.length > limits.controls) throw Error('render 必须返回 nodes 数组，最多 48 项')
    const nodes = out.nodes.map(validateNode)
    const keys = nodes.flatMap(n => n.key ? [n.key] : [])
    if (new Set(keys).size !== keys.length) throw Error('同一视图配置键重复')
    const bg = out.background
    if (bg === undefined) return { nodes }
    if (!isObject(bg) || !validKey(bg.key) || typeof bg.opacity !== 'number' || !(bg.opacity >= 0 && bg.opacity <= 1) ||
      typeof bg.blur !== 'number' || !(bg.blur >= 0 && bg.blur <= 40)) throw Error('背景参数无效')
    return { nodes, background: { key: bg.key, opacity: bg.opacity, blur: bg.blur } }
  })
}

export async function checkStudioAction(source: string) {
  await isolated(source, { slot: 'agent', today: '', config: {}, storage: {}, usage: [] }, async vm => {
    if (decode(vm, 'JSON.stringify(typeof action === "function")') !== true)
      throw Error('声明动作时需要 function* action(ctx, name)')
  })
}

export async function checkStudioProvider(source: string) {
  await isolated(source, { slot: 'service', today: '', config: {}, storage: {}, usage: [] }, async vm => {
    if (decode(vm, 'JSON.stringify(typeof service === "function")') !== true)
      throw Error('声明服务时需要 function* service(ctx, service, method, input)')
  })
}

// 生成器只通过 JSON 请求宿主服务。每个动作拥有全新的堆，等待审批不占用脚本 CPU 时间。
export async function runStudioAction(source: string, ctx: StudioContext, name: string | ServiceRequest,
  effect: (request: StudioEffect | ServiceRequest) => Promise<unknown>) {
  return isolated(source, ctx, async vm => {
    const entry = typeof name === 'string' ? 'action(ctx,' + JSON.stringify(name) + ')'
      : 'service(ctx,' + [name.service, name.method, name.input].map(x => JSON.stringify(x)).join(',') + ')'
    let script = 'const iterator = ' + entry + '; JSON.stringify(iterator.next())'
    for (let step = 0; step <= limits.effects; step++) {
      const next = decode(vm, script)
      if (!isObject(next) || typeof next.done !== 'boolean') throw Error('action 必须为生成器')
      if (next.done) {
        if (typeof name !== 'string') return values(next.value)
        if (next.value !== undefined && typeof next.value !== 'string') throw Error('动作结果须为文本')
        return (next.value ?? '') as string
      }
      if (step === limits.effects) throw Error('插件操作超过 12 步')
      const req = next.value
      if (!isObject(req)) throw Error('不支持的插件请求')
      if (req.op === 'service') {
        if (typeof req.service !== 'string' || typeof req.method !== 'string' ||
            req.service.includes('/') || req.method.includes('/')) throw Error('服务标识不合法')
        values(req.input)
      } else if (!['save', 'notify', 'check', 'read', 'fetch', 'model', 'git', 'ui'].some(k => k === req.op) ||
          (req.op !== 'save' && (typeof req.value !== 'string' || req.value.length > 8192))) throw Error('不支持的插件请求')
      if (req.op === 'save') values(req.value)
      const reply = await effect(req as unknown as StudioEffect)
      script = 'JSON.stringify(iterator.next(JSON.parse(' + JSON.stringify(JSON.stringify(reply ?? null)) + ')))'
    }
    throw Error('插件执行异常')
  })
}
