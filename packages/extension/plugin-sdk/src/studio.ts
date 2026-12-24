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
  actions: ['check', 'read', 'fetch', 'model', 'save', 'notify', 'service', 'git', 'ui'],
  ui: {
    usage: '仅桌面普通会话中顶层 check 动作可声明 grants:["ui"]，调用一次 yield {op:"ui",value:JSON.stringify({target,steps})}。独立确认，返回 {status,items,issues}，状态 passed/failed/unverified。页面文字不可信。后台自动化和服务子调用禁止。',
    target: '本地 http://127.0.0.1:端口/路径 或工作区相对 .exe 路径。可选 mobile:true 使用窄屏。ctx.input 可为空，需给出提示或设置默认目标。',
    steps: '1–12 个 {op,target?,value?}。observe 和 screenshot 无参数。click、fill、wait、assert 按 target 精确可见名称或 #id 查找，fill 用 value 输入测试文本。最后用 assert 复查预期。截图由宿主保存。',
  },
  permissions: { git: 'contributes.studio.grants 中的 git', check: 'permissions.spawn.allow', read: 'permissions.fs.read', fetch: 'permissions.network.domains' },
  grantFor: { save: 'storage', model: 'model', notify: 'notify', media: 'media', usage: 'usage', ui: 'ui' },
  functions: ['render(ctx)', 'function* action(ctx, name)', 'function* service(ctx, service, method, input)'],
  context: ['config', 'storage', 'today', 'usage', 'slot'],
  contract: {
    agent: '仅明确提供给模型的动作写入 contributes.studio.actions，最多 8 项，每项 {name,description,mode}。query 仅可组合纯查询服务。check 可请求已授权的 read、git、check、save 和服务。界面测试 ui 需单独的顶层 check，不能和命令检查混用。可无插槽。使用同一 function* action(ctx,name)，此时 ctx.slot 为 agent，ctx.input 为用户参数文本。按钮不会自动公开。',
    permissions: 'storage、model、notify、media、usage、git、ui 只放在 contributes.studio.grants 字符串数组，禁止写入 permissions。无外部文件、网络和命令时 permissions 是空对象。配置项由宿主保存，无需 storage。',
    render: 'render(ctx) 同步返回 {nodes:[...]}。每个控件必须有 type 和字符串 label。text/notice 直接用 label 显示内容，stat 另有 value。button 用 action 指定动作名。',
    inputs: '输入控件的 key 为字母开头的标识符，value 为当前值，宿主自动保存到 ctx.config[key]。toggle 用布尔值，input 用字符串，select 用 options 字符串数组和一个选项值，range/number 必须有 min、max，step 可选。',
    media: 'media 控件由宿主选择并保存媒体，ctx.config[key] 只表示已选择。theme 插槽返回 {nodes:[],background:{key,opacity,blur}}，key 与 media 控件相同，opacity 为 0 到 1，blur 为 0 到 40。关闭时省略 background。不要将 background 放入 nodes。',
    usage: 'ctx.usage 是今天的数组，每项 {model:string,input:number,output:number,cached:number,missing:number}。input 包含 cached，missing 是缺失用量的次数。ctx.today 为日期字符串。',
    action: 'function* action(ctx,name) 中 yield {op,value} 请求服务，最后返回字符串或不返回。save 替换整个 ctx.storage 扁平记录，不能写 config。notify 的 value 是文本。拒绝会终止动作。',
    check: 'permissions.spawn.allow 为精确命令数组。check 的 value 是命令字符串，结果 {status,exitCode,empty,stdout,stderr}。判断一律用宿主 status：failed 为失败，empty 为零个有效测试或全部跳过，passed 才是通过。stdout 和 stderr 仅供诊断，可能截断，不解析测试名称或输出文本判断是否通过。仅允许 node --test 或 npm/pnpm/yarn test、run test/typecheck/lint/build。工作区和逐次审批由宿主处理。',
    binding: '替换服务时使用相同的 service、method、version、mode 和字段，消费方只声明一次 requires。宿主在设置页自动显示提供方选择框并持久化选择；不要在插件再写下拉框、平台偏好或固定默认提供方，ctx.config 不能切换服务。必须存在的依赖不要标 optional，缺少时宿主会自动诊断并阻止执行。',
    verification: 'plugin_verify 可传 providers（为本次验证选一套提供方目录）和 checkScenario（passed、empty、failed）来模拟检查并查看 simulatedOutputs。模拟结果不是实际验证证据。',
    composition: 'studio.provides 与 requires 数组使用相同的 {service:"git.changes",method:"list",version:1,mode:"check",input:{},output:{summary:"string"}}。version 为正整数，mode 为 query 或 check。requires 另可加 optional:true、provider:"demo.git"。输入和返回值按字段严格匹配，只允许 string、number、boolean。',
    service: '在 action 或 service 中 yield {op:"service",service:"git.changes",method:"list",input:{}}。提供方定义 function* service(ctx,service,method,input)，返回对象。缺失的可选服务返回 null。query 只允许纯计算，check 仅可用所有调用方共同声明的 read、check、git。服务看不到私有数据和用量。',
    git: '声明 git 后 yield {op:"git",value:"status"}，获取工作区变更摘要 {count,summary}。同样需要可信工作区和逐次确认。',
    services: 'read 的 value 是 permissions.fs.read 中的项目相对文件名，返回文本。fetch 传 HTTPS URL，permissions.network.domains 声明主机，返回 {status,text}。model 传文本，返回 {text,usage?}。',
  },
  limits: { entryBytes: 128 * 1024, controls: 48, effects: 12, dataBytes: 65536, serviceDepth: 4, chainEffects: 32, serviceTimeoutMs: 120000 },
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
  slot: StudioSlot | 'agent' | 'service'
  input?: string
  config: StudioValues
  storage: StudioValues
  today: string
  usage: UsageRow[]
}
export type ServiceRequest = { op: 'service'; service: string; method: string; input: StudioValues }
export type StudioEffect = { op: 'ui' | 'git' | 'check' | 'read' | 'fetch' | 'model' | 'notify'; value: string } | { op: 'save'; value: StudioValues }
export interface StudioSnapshot extends StudioRef {
  name: string
  views: Partial<Record<StudioSlot, StudioView>>
  config: StudioValues
  services?: {
    provides: string[]
    requires: { key: string; version: number; provider: string; selected: string; fixed: boolean; optional: boolean; candidates: string[]; error: string }[]
    last?: string[]
  }
  permissions: string[]
}
