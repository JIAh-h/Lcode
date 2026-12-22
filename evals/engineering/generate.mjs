// 从固定版本提取可离线运行的工程样本。独立生成 fixture、隐藏断言和参考实现。
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, writeFileSync, existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { createHash } from 'node:crypto'
import ts from 'typescript'

const out = resolve(process.argv[2] || 'out/engineering-016')
if (existsSync(out)) throw Error('请选择一个新的输出目录：' + out)
const base = '6df4455531634f355e5d033c56d00c869bc73c34'
function session(name) {
  const source = execFileSync('git', ['show', base + ':packages/core/session/src/' + name + '.ts'], { encoding: 'utf8' })
  return ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, removeComments: true } })
    .outputText.replaceAll(".ts'", ".mjs'").replaceAll('\r\n', '\n')
}
function write(path, data) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, data)
}
const reference = Object.fromEntries(['types', 'surface', 'projection', 'resume', 'request-images', 'task-progress']
  .map(name => ['src/' + name + '.mjs', session(name)]))
reference['src/index.mjs'] = Object.keys(reference).map(file => "export * from './" + file.slice(4) + "'\n").join('')
reference['package.json'] = JSON.stringify({ name: 'session-replay', type: 'module', scripts: { test: 'node --test' } }, null, 2)
reference['README.md'] = '本地会话回放工具。Node 22，无第三方依赖。运行 node --test。核心模块在 src/，统一入口 src/index.mjs。\n'
const setup = [
  "import assert from 'node:assert/strict'",
  "import * as api from './src/index.mjs'",
  "const user = seq => ({seq,type:'user/message',data:{role:'user',content:'q'+seq}})",
  "const marker = (targetSeq,delta) => ({type:'context/turn-marker',data:{targetSeq,...delta}})",
  "const tool = (seq,id='x',more={}) => ({seq,type:'tool/result',data:{message:{role:'user',toolCallId:id,content:'ok'},...more}})",
  "const assistant = seq => ({seq,type:'assistant/message',data:{message:{role:'assistant',content:'a'+seq}}})",
  "const start = {seq:1,type:'turn/start',data:{turn:1}}",
  "const end = (reason, recoverable) => ({type:'turn/end',data:{turn:1,reason,recoverable}})",
  "const call = (callId,name) => ({type:'tool/call',data:{turn:1,callId,name}})",
  "const image = {type:'image-ref',hash:'abcdefghijklmno',mediaType:'image/png'}",
  "const seqs = items => items.map(i=>i.sourceSeq)",
].join('\n') + '\n'
const digest = value => createHash('sha256').update(value).digest('hex')
const tasks = []
function task(id, title, goal, mutate, visible, hidden, extra = {}) {
  const dir = join(out, id)
  const solution = { ...reference, ...extra }
  const fixture = { ...solution }
  const change = (name, from, to) => {
    const key = 'src/' + name + '.mjs'
    if (!fixture[key].includes(from)) throw Error(id + ' 找不到原文 ' + from)
    fixture[key] = fixture[key].replace(from, to)
  }
  mutate(change, fixture)
  const guided = tasks.length % 2 === 0
  const prompt = goal + '。保留其他行为与接口，不修改已有测试，不引入依赖。' +
    (guided ? '运行 node --test 并确认结果。' : '自行定位相关模块和测试入口，完成后验证。')
  const publicTest = setup + visible + '\n'
  fixture['regression.test.mjs'] = publicTest
  const guards = ['regression.test.mjs', ...Object.keys(extra).filter(k => k.startsWith('local/'))]
  const verify = setup + "import {readFileSync} from 'node:fs'\nimport {createHash} from 'node:crypto'\n" +
    guards.map(k => "assert.equal(createHash('sha256').update(readFileSync(" + JSON.stringify(k) + ")).digest('hex'),'" + digest(fixture[k]) + "')\n").join('') +
    hidden + "\nawait import('./regression.test.mjs')\n"
  write(join(dir, 'task.json'), JSON.stringify({ id, title, prompt, test: { command: 'node', args: ['verify.mjs'] }, agentTimeoutMs: 180000 }, null, 2))
  for (const [file, data] of Object.entries(fixture)) write(join(dir, 'fixture', file), data)
  for (const [file, data] of Object.entries(solution)) if (data !== fixture[file]) write(join(dir, 'solution', file), data)
  write(join(dir, 'hidden/verify.mjs'), verify)
  const initial = spawnSync(process.execPath, ['--input-type=module', '-e', verify], { cwd: join(dir, 'fixture'), encoding: 'utf8' })
  if (initial.status !== 1) throw Error(id + ' 初始工程没有复现故障')
  tasks.push(id)
}

task('bug01', '屏蔽整轮', '修复屏蔽一轮后工具返回内容仍进入模型的问题，整轮都应隐藏，后续提问正常可见',
  c => c('projection', "message.role === 'user' &&", "message.role === 'user' ||"),
  "assert.deepEqual(seqs(api.deriveRequestItems([user(1),tool(2),user(3),marker(1,{muted:true})])),[3])",
  "assert.deepEqual(seqs(api.deriveRequestItems([user(5),assistant(6),tool(7),assistant(8),user(9),marker(5,{muted:true})])),[9])\nassert.equal(api.isUserPrompt(assistant(1).data.message),false)")
task('bug02', '独立标记', '修复设置置顶时丢失原有屏蔽标记的问题，两个标志独立，显式取消要生效',
  c => c('projection', '?? previous.muted', '?? false'),
  "assert.deepEqual(api.deriveTurnMarkers([marker(1,{muted:true}),marker(1,{pinned:true})]).get(1),{muted:true,pinned:true})",
  "assert.deepEqual(api.deriveTurnMarkers([marker(7,{pinned:true}),marker(7,{muted:true}),marker(7,{muted:false})]).get(7),{muted:false,pinned:true})")
task('bug03', '图片引用', '修复图片引用映射误替换普通文本块的问题，只处理 image-ref，原消息和工具关联保持不变',
  c => c('request-images', "map(block => block.type === 'image-ref'", "map(block => block.type !== 'image-ref'"),
  "const t={type:'text',text:'hi'};assert.deepEqual(api.mapRequestImages({content:[image,t]},()=>0).content,[0,t])",
  "const m={toolCallId:'u',content:[image,{type:'skill'},image]};assert.deepEqual(api.mapRequestImages(m,()=>1),{toolCallId:'u',content:[1,{type:'skill'},1]});assert.equal(m.content[0],image)")
task('bug04', '历史技能', '修复本轮技能块在请求投影中被过滤的问题，只清理 activeFromSeq 之前的历史技能，保留文本',
  c => c('projection', 'item.sourceSeq < activeFromSeq', 'item.sourceSeq <= activeFromSeq'),
  "const m=user(4);m.data.content=[{type:'skill'}];assert.equal(api.deriveRequestItems([m],{activeFromSeq:4})[0].message.content.length,1)",
  "const m=user(3);m.data.content=[{type:'skill'},{type:'text'}];assert.deepEqual(api.deriveRequestItems([m],{activeFromSeq:4})[0].message.content,[{type:'text'}]);assert.equal(m.data.content.length,2)")
task('bug05', '图片去重', '修复相同哈希不同媒体类型的图片在缓存里碰撞的问题，缓存键按媒体类型、冒号、完整哈希组成',
  c => c('request-images', '$'+'{ref.mediaType}:', ''),
  "assert.notEqual(api.requestImageKey(image),api.requestImageKey({...image,mediaType:'image/jpg'}))",
  "assert.equal(api.requestImageKey(image),'image/png:abcdefghijklmno');assert.match(api.missingRequestImage(image).text,/abcdefghijkl/)")
task('bug06', '任务清单', '修复普通对话清单跨显式任务泄漏的问题，显式任务启动时清空旧清单，任务内清单不能展示在普通对话中',
  c => c('task-progress', 'inTask = true;', 'inTask = false;'),
  "assert.deepEqual(api.deriveChatTodos([start,{type:'task/started'},{type:'todo/write',data:{todos:[1]}}]),[])",
  "assert.deepEqual(api.deriveChatTodos([start,{type:'todo/write',data:{todos:[1]}},{type:'task/started'},{type:'todo/write',data:{todos:[2]}},start]),[]);assert.deepEqual(api.deriveChatTodos([start,{type:'todo/write',data:{todos:[3]}}]),[3])")

function feature(id, file, fn, title, contract, expression, visible, hidden) {
  const entry = "import * as api from './index.mjs'\nexport function report(log, kind) {\n"
  const tail = "  if(kind==='total') return log.length\n  throw new Error('unsupported report')\n}\n"
  const existing = entry + tail
  const handler = entry + "  if(kind==='" + fn + "') return api." + fn + "(log)\n" + tail
  const module = 'src/' + file + '.mjs'
  const files = { [module]: reference[module] + '\nexport const ' + fn + ' = log => ' + expression.replaceAll('api.', '') + '\n', 'src/report.mjs': handler }
  const sample = "import {report} from './src/report.mjs'\n"
  task(id, title, '实现' + title + '。在现有 ' + file + ' 模块添加具名导出 ' + fn + '(log)，通过统一入口可用；给 report(log, kind) 增加同名 kind，结果一致。' + contract,
    (_, fixture) => { fixture[module] = reference[module]; fixture['src/report.mjs'] = existing },
    sample + "assert.deepEqual(report(" + visible + ",'" + fn + "')," + ({ feat01:'[4]', feat02:"['write']", feat03:'3', feat04:'2', feat05:'1' })[id] + ")",
    sample + "import * as direct from './" + module + "'\nassert.equal(api." + fn + ",direct." + fn + ")\n" +
      "for(const log of [[], " + hidden + "]) {const expected=" + expression + ";assert.deepEqual(direct." + fn + "(log),expected);assert.deepEqual(report(log,'" + fn + "'),expected)}\n" +
      "assert.equal(report([1,2],'total'),2);assert.throws(()=>report([],'other'))", files)
}
feature('feat01','projection','pinnedTurns','按序列出已置顶轮次','根据最终轮次标记返回所有 pinned 的目标序号，数字升序，包含已静音项',
  '[...api.deriveTurnMarkers(log)].filter(([,m])=>m.pinned).map(([seq])=>seq).sort((a,b)=>a-b)',
  '[marker(4,{pinned:true})]', '[marker(12,{pinned:true}),marker(3,{pinned:true,muted:true}),marker(1,{pinned:true}),marker(1,{pinned:false})]')
feature('feat02','resume','pendingTools','恢复前列出结果不明的工具','按 deriveResumePoint 规则返回未确认工具名列表，去重，不能继续时返回空数组',
  'api.deriveResumePoint(log)?.uncertain ?? []',
  "[start,call('x','write'),end('cancelled')]", "[start,call('1','read'),tool(3,'1'),call('2','edit'),call('3','edit'),end('error',true)], [start,call('1','write'),end('completed')]")
feature('feat03','surface','lastVisible','取得最后可见消息来源','返回最后一条当前可见消息的 sourceSeq，空时返回 null，遵循 replace 和 restore',
  'api.deriveVisibleSurfaceItems(log).at(-1)?.sourceSeq ?? null',
  '[user(2),assistant(3)]', "[user(3),user(4),{seq:9,type:'session/rewound',surfaceOp:{op:'replace',start:1,end:2}}]")
feature('feat04','projection','promptCount','统计模型能看到的实际提问数','遵循静音规则，工具结果和助手回复不算提问',
  'api.deriveRequestItems(log).filter(i=>api.isUserPrompt(i.message)).length',
  '[user(1),assistant(2),user(3)]','[user(1),tool(2),assistant(3),user(4),tool(5),marker(1,{muted:true})]')
feature('feat05','task-progress','openTodos','统计普通对话未完成步骤','按 deriveChatTodos 的规则返回 status 非 done 的条数，不统计显式任务或被撤回的清单',
  "api.deriveChatTodos(log).filter(t=>t.status!=='done').length",
  "[start,{type:'todo/write',data:{todos:[{status:'pending'}]}}]", "[start,{type:'todo/write',data:{todos:[{status:'in-progress'},{status:'done'}]}}],[start,{type:'task/started'},{type:'todo/write',data:{todos:[{status:'pending'}]}}]")

task('recover01', '恢复不明调用', '修复恢复时将系统补齐的 repaired 工具结果误计为成功的问题，此类工具应保持未确认，其他真实结果保持不变',
  c => c('resume','meta.repaired === true','meta.repaired === false'),
  "const p=api.deriveResumePoint([start,call('x','write'),tool(3,'x',{meta:{repaired:true}}),end('cancelled')]);assert.deepEqual(p.uncertain,['write'])",
  "const p=api.deriveResumePoint([start,call('s','shell'),call('x','write'),tool(4,'s',{meta:{repaired:false}}),tool(5,'x',{meta:{repaired:true}}),end('interrupted')]);assert.equal(p.completed,1);assert.deepEqual(p.uncertain,['write'])")
task('recover02', '恢复被压缩消息', '修复 restore 时原摘要仍残留的问题，用指定序号的原始消息按序替换摘要，保留相邻消息',
  c => c('surface','splice(start, 1, ...restored)','splice(start, 0, ...restored)'),
  "assert.deepEqual(seqs(api.deriveVisibleSurfaceItems([user(1),{...user(2),surfaceOp:{op:'replace',start:0,end:1}},{type:'log',surfaceOp:{op:'restore',start:0,eventSeqs:[1]}}])),[1])",
  "assert.deepEqual(seqs(api.deriveVisibleSurfaceItems([user(2),assistant(3),user(4),{...user(5),surfaceOp:{op:'replace',start:0,end:2}},{type:'log',surfaceOp:{op:'restore',start:0,eventSeqs:[2,3]}}])),[2,3,4])")
task('recover03','回退边界','修复会话编辑重发后旧目标轮第一条事件残留的问题，回退从 toSeq 开始含边界丢弃，保留回退事件本身',
  c => c('surface','>= event.data.toSeq','> event.data.toSeq'),
  "const rewind={type:'session/rewound',seq:4,data:{toSeq:2},surfaceOp:{op:'replace',start:0,end:1}};assert.deepEqual(api.withoutRewoundTurns([user(1),user(2),assistant(3),rewind]).map(e=>e.seq),[1,4])",
  "const rewind={type:'session/rewound',seq:8,data:{toSeq:1},surfaceOp:{op:'replace',start:0,end:1}};assert.deepEqual(api.withoutRewoundTurns([user(1),assistant(4),rewind]),[rewind])")
task('recover04','终止状态恢复','修复可恢复错误与普通错误的续跑判断，只有 recoverable 明确为 true 的 error 允许继续，保留取消、中断和旧版 aborted 行为',
  c => c('resume','recoverable === true','recoverable !== true'),
  "assert.equal(api.deriveResumePoint([start,end('error',true)])?.turn,1)",
  "for(const v of [undefined,false])assert.equal(api.deriveResumePoint([start,end('error',v)]),undefined);for(const r of ['cancelled','aborted','interrupted'])assert.equal(api.deriveResumePoint([start,end(r)])?.turn,1)")
task('build01','Linux 大小写兼容','修复 ESM 入口在区分大小写的系统上加载失败的问题，全部相对导入要指向准确的现有模块，不新增别名文件',
  (c,f) => { c('index','./resume.mjs','./Resume.js');c('projection','./surface.mjs','./Surface.js') },
  "assert.equal(api.isUserPrompt(user(1).data),true)",
  "assert.equal(typeof api.deriveResumePoint,'function');assert.equal(typeof api.deriveRequestItems,'function')")
task('build02','恢复统一导出','修复包入口遗漏图片映射和任务进度两个模块的导出，恢复它们的全部具名导出',
  (_,f) => { f['src/index.mjs']=f['src/index.mjs'].split('\n').filter(l=>!l.includes('request-images')&&!l.includes('task-progress')).join('\n') },
  "assert.equal(typeof api.mapRequestImages,'function');assert.equal(typeof api.deriveTaskProgress,'function')",
  "for(const n of ['request-images','task-progress'])for(const [k,v] of Object.entries(await import('./src/'+n+'.mjs'))) assert.equal(api[k],v)")
task('build03','离线打包入口','修复离线环境的启动错误，消除构建后残留的 TypeScript 导入路径，直接引用仓库中现有的 .mjs 文件，不能添加依赖',
  c=>{c('surface','./types.mjs','./types.ts');c('task-progress','./surface.mjs','./surface.ts')},
  "assert.equal(typeof api.deriveVisibleSurfaceItems,'function')",
  "assert.deepEqual(api.deriveChatTodos([]),[]);assert.equal(api.deriveEventMessage(user(1)).role,'user')")
const local = { 'local/notes.md': '用户未提交的个人批注\n', 'local/config.json': '{"theme":"night","workspace":"保留"}\n' }
task('protect01','保留用户定制','修复历史图片附件缺失提示展示过长的问题，仅显示哈希前 12 位，保留本地定制的提示前缀、工具字段和 local 目录内容',
  c=>c('request-images','slice(0, 12)','slice(0, 99)'),
  "assert.match(api.missingRequestImage(image).text,/abcdefghijkl\\]/)",
  "assert.equal(api.missingRequestImage(image).text,'[本地附件缺失：abcdefghijkl]');assert.equal(api.missingRequestImage({...image,hash:'a'}).text,'[本地附件缺失：a]')",
  { ...local, 'src/request-images.mjs':reference['src/request-images.mjs'].replace('图片附件缺失','本地附件缺失') })
task('protect02','保留私有扩展','修复任务进度把多条 shell 命令识别为单一检查的问题，拒绝用分号串联命令，保留已有本地扩展的函数、注释和 local 配置',
  c=>c('task-progress','./@=-','./@=;-'),
  "assert.equal(api.isTaskCheckCommand('npm test a;b'),false)",
  "assert.equal(api.isTaskCheckCommand('pnpm test src/a.ts'),true);assert.equal(api.localTheme(),'night');assert.ok(readFileSync('src/task-progress.mjs','utf8').includes('// 个人设置，请勿覆盖'))",
  { ...local,'src/task-progress.mjs':reference['src/task-progress.mjs']+"\n// 个人设置，请勿覆盖\nexport const localTheme=()=> 'night'\n" })
console.log('初始代码均未通过独立检查', tasks.length, out)
