import { isTaskCheckCommand } from '@lcode/session'
import { normalizePath } from '@lcode/util'
import type { SessionEvent, TaskSpec } from '@lcode/session'
import { parseRecord, pluginChecks } from './evidence.ts'

const restriction = /只读(?:分析|查看|模式|操作|探索|[，,。！!\s]|$)|只(?:需|要)?(?:分析|解释|讨论|给(?:出)?建议|查看|看一下)|(?:不要|别|禁止|不允许|先不)(?:直接|实际|动手)?(?:修改|改动|改|动|写入|写|执行|运行|操作|实现)(?:任何|项目|本地|源|代码|文件|命令|操作|程序|[，,。！!\s]|$)|\bread[- ]only\b|\b(?:do not|don't|no) (?:edit|modify|change|run|write)/i
const question = /是否|应不应该|要不要|需不需要|建议|怎么(?:做|改|修|实现)|如何|为什么|解释一下|给我讲讲|讲解一下|^(?:请问|分析|帮我(?:看看|看一下|分析|排查)|how |why |should |what )/i
const action = /^(?:(?:请|麻烦|帮我|给我|现在|直接|先|再|please )\s*)*(?:修复|修改|改成|实现|开发|添加|新增|增加|创建|新建|生成|重构|优化|更新|替换|删除|移除|补充|补上|补齐|写一个|完成|调整|解决|(?:把|将).{1,120}(?:改|换|移|删|加|设|调)|运行测试|执行测试|(?:fix|implement|add|create|write|update|change|refactor|remove|run tests)\b)/i

export function isUiCheck(text: string) {
  return /^(?:请|帮我|仅|只|直接|\s)*(?:(?:用|通过|使用).{0,36}?插件\s*)?(?:检查|验证|测试|验收|打开)(?:一下)?\s*(?:本地)?(?:页面|网页|界面|窗口|浏览器|桌面应用|https?:\/\/|UI|[\w./-]+\.exe\b)/i.test(text)
    && !/修复|修改|调整|添加|新增|实现|开发|优化|写入|重构|创建|生成|删除|发布|部署|解释|建议|如何|怎么|为什么|[？?]/.test(text)
}

export function intent(text: string) {
  if (/^(?:你好|hi|hello|谢谢)[!！。 ]*$/i.test(text)) return 'chat'
  if (/先别动|先别改|不要动手|暂不执行|只看不改|不要做任何改动|仅分析|只做分析|只给方案|只提供建议|不要更改|先不做修改|先停止|停止执行|停止修改/.test(text) || restriction.test(text)) return 'read'
  if (/^(?:继续(?:吧|执行|完成|上次的任务|刚才的任务|上一个任务|修复|验证|任务)?|接着做|接着上次做|continue|resume)[。！! ]*$/i.test(text)) return 'continue'
  if (/^(?:(?:可以|好的?|那就)[，, ]*)?(?:开始吧|开始执行|按(?:这个|上述|之前的|你的|刚才的)?方案(?:执行|实施|做|开始)|按你说的做|go ahead)[。！! ]*$/i.test(text)) return 'confirm'
  if (/^(?:先|请|帮我)?(?:给出|制定|设计|提供).*(?:方案|计划)[。！! ]*$/.test(text)) return 'consult'
  // “实现函数判断日期是否有效”描述的是功能；保留真正的咨询和否定指令。
  const query = action.test(text) && !/[?？]/.test(text)
    ? text.replace(/(?:判断|校验|检测|验证)[^，。；\n]{0,80}?是否(?=有效|为|正确|合法|存在|符合|可用)/g, '')
    : text
  if (isUiCheck(text) && !/要不要|需不需要|应不应该/.test(query)) return 'work'
  if (/是否|要不要|需不需要|应不应该/.test(query)) return 'consult'
  if (/(?:并|然后|再)(?:帮我)?(?:修复|修改|实现|解决)/.test(text) && !/[？?]/.test(text)) return 'work'
  if (question.test(query) || /[?？]\s*$/.test(text)) return 'consult'
  if (testOnly(text) || action.test(text)) return 'work'
  return 'other'
}

export function testOnly(goal: string) {
  return /^(?:请|帮我|仅|只|直接|运行|执行|跑一下|跑|\s)*(?:测试|回归测试|单元测试|run tests)[。！! ]*$/i.test(goal)
}

const fileAction = /^((?:(?:请|帮我|给我|先|再|并)\s*)*(?:创建|新增|新建|生成|修改|更新|修复|编辑|重构))\s*(.+)$/
const target = /^[`"“]?([\w.-]+(?:[\\/][\w.-]+)*\.[a-z0-9]+)[`"”]?$/i

// 仅拆分明确的并列文件名，不把“修改 a.ts 和相关逻辑”里的自由文本猜成路径。
function expandTargets(clause: string) {
  const match = fileAction.exec(clause)
  if (!match) return [clause]
  const names = match[2]!.split(/\s*(?:、|和|与|及)\s*/)
  return names.length > 1 && names.every(name => target.test(name))
    ? names.map(name => match[1] + ' ' + name) : [clause]
}

export function automaticSpec(goal: string): TaskSpec {
  const clauses = goal.replace(/然后\s*(?=创建|新增|新建|生成|修改|更新|修复|编辑|重构|优化|实现|补充)/g, '，再')
    .split(/[，,；;。\n]|然后|并且|同时|并(?=更新|修改|添加|修复|补|运行|执行|确认结果)/)
    .map(s => s.trim()).filter(Boolean).flatMap(expandTargets)
  const constraints = clauses.filter(s => /^(?:不要|不许|不得|不能|禁止|避免|保留|保持|只允许|只能|仅限|不新增|不增加|不改)/.test(s))
  const deliverables: string[] = []
  for (const clause of clauses) {
    if (constraints.includes(clause) || !action.test(clause) ||
        /^(?:再|先)?(?:运行|执行|跑|完成后(?:自行)?(?:验证|检查|测试|回归)$)/.test(clause)) continue
    const last = deliverables.at(-1)
    // “修改 a.ts，实现函数…”及其输入输出描述属于同一项，第二个文件目标仍单独验收。
    if (last && !/[\w-]+\.[a-zA-Z0-9]+/.test(clause) &&
        (/^(?:修改|更新|创建|新建)\s*[\w./-]+\.\w+$/.test(last) && /^实现/.test(clause) ||
         /(?:实现|编写).*函数/.test(last) && /^(?:将|把).*(?:转换|转为|替换|改为)/.test(clause))) {
      deliverables[deliverables.length - 1] = last + ' ' + clause
    } else deliverables.push(clause)
  }
  if (!deliverables.length) deliverables.push(goal)
  const checks: TaskSpec['checks'][number][] = []
  const seen = new Set<string>()
  const deliverablePlan = deliverables.map((clause, i) => {
    const order = i > 0 && /^再/.test(clause) ? { after: i - 1 } : {}
    const first = fileAction.exec(clause)?.[2]?.split(/\s+/)[0]
    const name = first && target.exec(first)?.[1]
    if (!name) return order
    const path = normalizePath(name)
    if (path.split('/').includes('..') || seen.has(path)) return order
    seen.add(path)
    checks.push({ kind: 'fileChanged', path })
    return { ...order, check: checks.length - 1 }
  })
  for (const clause of clauses) {
    const cmd = /^(?:请|帮我|再|并|使用)*\s*(?:执行|运行|跑一下)\s*[`"]?([a-z][\w ./@=-]*)[`"]?$/i.exec(clause)?.[1]?.trim()
    if (cmd && isTaskCheckCommand(cmd)) checks.push({ kind: 'commandSucceeded', command: cmd })
  }
  const repair = !testOnly(goal) && intent(goal) === 'work' && !/不要重试|不要修复|不自动修复|禁止重试|只跑一次|提交|推送|部署|发布|删除|commit|push|deploy|release/i.test(goal)
  return { goal, automatic: true, repairOnce: repair, constraints, todos: [], checks, deliverables, deliverablePlan }
}

// 由主模型选择检查，系统识别计划与调用中的常见测试命令。拒绝复合命令和自由脚本。
export function isTestCall(raw: string) {
  const { command } = parseRecord(raw)
  // 识别已执行的项目检查不等于允许在仅测试或自动修复阶段执行任意仓库脚本。
  return isTaskCheckCommand(command) && !/^(?:node scripts\/|(?:pnpm|npm|yarn) (?:run )?(?:build|check|lint|typecheck|verify)\b)/.test(command)
}

export function observedTests(events: readonly SessionEvent[], root?: string) {
  const commands = new Set<string>()
  const plugins = new Set<string>()
  for (const event of events) {
    if (event.type === 'tool/call' && event.data.name === 'plugin_call') plugins.add(event.data.callId)
    if (event.type === 'tool/result' && (!event.surfaceOp || event.surfaceOp === 'append') &&
        plugins.delete(event.data.message.toolCallId) && !event.data.message.isError && !event.data.error) {
      for (const item of pluginChecks(event.data.meta, root)) commands.add(item.command)
    }
    if (event.type === 'todo/write' && event.data.tests) {
      for (const cmd of event.data.tests) if (isTaskCheckCommand(cmd)) commands.add(cmd)
    }
    if (event.type !== 'tool/call' || event.data.name !== 'shell') continue
    const { command } = parseRecord(event.data.arguments)
    if (isTaskCheckCommand(command)) commands.add(command)
  }
  return [...commands].map(command => ({ kind: 'commandSucceeded' as const, command }))
}
