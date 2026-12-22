import { PLUGIN_MANIFEST_SCHEMA, STUDIO_GRANTS, STUDIO_SLOTS, type StudioContribution } from '@lcode/plugin-manifest'
import { PLUGIN_RPC_PROTOCOL } from './protocol.ts'

export const STUDIO_CONTROLS = ['text', 'stat', 'button', 'range', 'number', 'select', 'toggle', 'input', 'media', 'notice'] as const
export const studioCatalog = (version: string) => ({
  product: version, sdk: 2, protocol: PLUGIN_RPC_PROTOCOL, runtime: 'QuickJS',
  manifest: {
    $schema: PLUGIN_MANIFEST_SCHEMA, id: 'author.plugin', name: '插件名', version: '1.0.0',
    engines: { lcode: '>=' + version }, entry: './index.js', permissions: {},
    contributes: { studio: { sdk: 2, slots: ['settings.section'], grants: [] } },
  },
  packaging: '按 manifest 的字段生成 lcode.json，保留 $schema 和 ./ 前缀。不要添加 description、author 等字段。package.json 必须有 "type":"module"。index.js 定义普通全局函数，无 import/export/require、DOM 或异步 API。',
  slots: STUDIO_SLOTS, grants: STUDIO_GRANTS, controls: STUDIO_CONTROLS,
  actions: ['check', 'read', 'fetch', 'model', 'save', 'notify'],
  permissions: { check: 'permissions.spawn.allow', read: 'permissions.fs.read', fetch: 'permissions.network.domains' },
  grantFor: { save: 'storage', model: 'model', notify: 'notify', media: 'media', usage: 'usage' },
  functions: ['render(ctx)', 'function* action(ctx, name)'],
  context: ['config', 'storage', 'today', 'usage', 'slot'],
  contract: {
    agent: '仅明确提供给模型的动作写入 contributes.studio.actions，最多 8 项，每项 {name,description,mode}。mode 为 query 时只返回文本，不能 yield；check 仅可请求已授权的 read、check、save。可无插槽。使用同一 function* action(ctx,name)，此时 ctx.slot 为 agent，ctx.input 为用户参数文本。按钮不会自动公开。',
    permissions: 'storage、model、notify、media、usage 只放在 contributes.studio.grants 字符串数组，禁止写入 permissions。无外部文件、网络和命令时 permissions 是空对象。配置项由宿主保存，无需 storage。',
    render: 'render(ctx) 同步返回 {nodes:[...]}。每个控件必须有 type 和字符串 label。text/notice 直接用 label 显示内容，stat 另有 value。button 用 action 指定动作名。',
    inputs: '输入控件的 key 为字母开头的标识符，value 为当前值，宿主自动保存到 ctx.config[key]。toggle 用布尔值，input 用字符串，select 用 options 字符串数组和一个选项值，range/number 必须有 min、max，step 可选。',
    media: 'media 控件由宿主选择并保存媒体，ctx.config[key] 只表示已选择。theme 插槽返回 {nodes:[],background:{key,opacity,blur}}，key 与 media 控件相同，opacity 为 0 到 1，blur 为 0 到 40。关闭时省略 background。不要将 background 放入 nodes。',
    usage: 'ctx.usage 是今天的数组，每项 {model:string,input:number,output:number,cached:number,missing:number}。input 包含 cached，missing 是缺失用量的次数。ctx.today 为日期字符串。',
    action: 'function* action(ctx,name) 中 yield {op,value} 请求服务，最后返回字符串或不返回。save 替换整个 ctx.storage 扁平记录，不能写 config。notify 的 value 是文本。拒绝会终止动作。',
    check: 'permissions.spawn.allow 为精确命令数组。check 的 value 是命令字符串，结果 {exitCode,stdout,stderr}。仅允许 node --test 或 npm/pnpm/yarn test、run test/typecheck/lint/build。工作区和逐次审批由宿主处理。',
    services: 'read 的 value 是 permissions.fs.read 中的项目相对文件名，返回文本。fetch 传 HTTPS URL，permissions.network.domains 声明主机，返回 {status,text}。model 传文本，返回 {text,usage?}。',
  },
  limits: { entryBytes: 128 * 1024, controls: 48, effects: 12, dataBytes: 65536 },
  legacy: '受信任代码，直接运行在宿主或渲染进程内',
})

export type StudioSlot = StudioContribution['slots'][number]
export type StudioRef = { id: string; version: string }
export type StudioValues = Record<string, string | number | boolean>
export interface UsageRow {
  model: string
  input: number
  output: number
  cached: number
  missing: number
}
export interface StudioNode {
  type: typeof STUDIO_CONTROLS[number]
  label: string
  key?: string
  value?: string | number | boolean
  min?: number
  max?: number
  step?: number
  options?: string[]
  action?: string
}
export interface StudioView {
  mediaUrl?: string
  nodes: StudioNode[]
  background?: { key: string; opacity: number; blur: number }
}
export interface StudioContext {
  slot: StudioSlot | 'agent'
  input?: string
  config: StudioValues
  storage: StudioValues
  today: string
  usage: UsageRow[]
}
export type StudioEffect = { op: 'check' | 'read' | 'fetch' | 'model' | 'notify'; value: string } | { op: 'save'; value: StudioValues }
export interface StudioSnapshot extends StudioRef {
  name: string
  views: Partial<Record<StudioSlot, StudioView>>
  config: StudioValues
  permissions: string[]
}
