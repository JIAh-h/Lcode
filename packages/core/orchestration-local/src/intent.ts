import type { SessionEvent, TaskSpec } from '@lcode/session'
import { parseRecord } from './evidence.ts'

const restriction = /只读(?:分析|查看|模式|操作|探索|[，,。！!\s]|$)|只(?:需|要)?(?:分析|解释|讨论|给(?:出)?建议|查看|看一下)|(?:不要|别|禁止|不允许|先不)(?:直接|实际|动手)?(?:修改|改动|改|动|写入|写|执行|运行|操作|实现)(?:任何|项目|本地|源|代码|文件|命令|操作|程序|[，,。！!\s]|$)|\bread[- ]only\b|\b(?:do not|don't|no) (?:edit|modify|change|run|write)/i
const question = /是否|应不应该|要不要|需不需要|建议|怎么(?:做|改|修|实现)|如何|为什么|解释一下|给我讲讲|讲解一下|^(?:请问|分析|帮我(?:看看|看一下|分析|排查)|how |why |should |what )/i
const action = /^(?:(?:请|麻烦|帮我|给我|现在|直接|先|再|please )\s*)*(?:修复|修改|改成|实现|开发|添加|新增|增加|创建|新建|生成|重构|优化|更新|替换|删除|移除|补充|补上|补齐|写一个|完成|调整|解决|(?:把|将).{1,120}(?:改|换|移|删|加|设|调)|运行测试|执行测试|(?:fix|implement|add|create|write|update|change|refactor|remove|run tests)\b)/i

export function intent(text: string) {
  if (/^(?:你好|hi|hello|谢谢)[!！。 ]*$/i.test(text)) return 'chat'
  if (restriction.test(text)) return 'read'
  if (/^(?:继续(?:吧|执行|完成|上次的任务)?|接着做|continue|resume)[。！! ]*$/i.test(text)) return 'continue'
  if (/^(?:可以[，, ]*)?(?:开始吧|开始执行|按(?:这个|上述)?方案执行|go ahead)[。！! ]*$/i.test(text)) return 'confirm'
  if (/是否|要不要|需不需要|应不应该/.test(text)) return 'consult'
  if (/(?:并|然后|再)(?:帮我)?(?:修复|修改|实现|解决)/.test(text) && !/[？?]/.test(text)) return 'work'
  if (question.test(text) || /[?？]\s*$/.test(text)) return 'consult'
  if (testOnly(text) || action.test(text)) return 'work'
  return 'other'
}

export function testOnly(goal: string) {
  return /^(?:请|帮我|仅|只|直接|运行|执行|跑一下|跑|\s)*(?:测试|回归测试|单元测试|run tests)[。！! ]*$/i.test(goal)
}

export function automaticSpec(goal: string): TaskSpec {
  return {
    goal, automatic: true, repairOnce: false, constraints: [], todos: [], checks: [],
  }
}

// 由主模型选择检查，系统识别计划与调用中的常见测试命令。拒绝复合命令和自由脚本。
const testCommand = /^(?:(?:pnpm|npm|yarn) (?:run )?(?:test|typecheck|check|lint)|node --test|pytest|python -m pytest|cargo test|go test)(?: [\w./@=-]+)*$/
export function isTestCall(raw: string) {
  const { command } = parseRecord(raw)
  return typeof command === 'string' && testCommand.test(command)
}

export function observedTests(events: readonly SessionEvent[]) {
  const commands = new Set<string>()
  for (const event of events) {
    if (event.type === 'todo/write' && event.data.tests) {
      for (const cmd of event.data.tests) if (testCommand.test(cmd)) commands.add(cmd)
    }
    if (event.type !== 'tool/call' || event.data.name !== 'shell') continue
    const { command } = parseRecord(event.data.arguments)
    if (typeof command === 'string' && command.length <= 1024 && testCommand.test(command)) commands.add(command)
  }
  return [...commands].map(command => ({ kind: 'commandSucceeded' as const, command }))
}
