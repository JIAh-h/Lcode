import { checks, defaults, type Choice, type Draft, type Trigger } from '@lcode/automation'

const days = [0, 1, 2, 3, 4, 5, 6]
const weekday = '日一二三四五六'

/** 本地识别常用句式，仅填表。用户可检查和更改所有字段。 */
export function propose(text: string, workspace: string, plugins: Choice[] = []): Draft {
  const input = text.trim()
  let trigger: Trigger
  const interval = /每(?:隔)?\s*(\d+)\s*(分钟|小时)/.exec(input)
  const time = /(\d{1,2})(?:[:：](\d\d)|点(?:(\d{1,2})分?)?)/.exec(input)
  const week = /每(?:周|星期)([一二三四五六日天])/.exec(input)
  const file = /([\w./-]+\.\w+)\s*(?:文件\s*)?(?:发生|被)?(?:变更|变化|修改)/.exec(input)
  if (/每天|每日|工作日|每周|每星期/.test(input)) {
    if (!time || (/每周|每星期/.test(input) && !week)) throw Error('请写明时间和星期，例如每周一 09:00')
    const hour = Number(time[1]) + (/下午|晚上/.test(input) && Number(time[1]) < 12 ? 12 : 0)
    trigger = { kind: 'calendar', time: String(hour).padStart(2,'0') + ':' + (time[2] ?? time[3] ?? '00').padStart(2,'0'),
      days: week ? [weekday.indexOf(week[1]!.replace('天','日'))] : /工作日/.test(input) ? [1,2,3,4,5] : days }
  } else if (interval) trigger = { kind: 'interval', minutes: Number(interval[1]) * (interval[2] === '小时' ? 60 : 1) }
  else if (file) trigger = { kind: 'file', path: file[1]! }
  else if (/提交后|commit 后|每次提交|HEAD 变化/i.test(input)) trigger = { kind: 'commit' }
  else if (/手动/.test(input)) trigger = { kind: 'manual' }
  else throw Error('请写明触发条件，例如每天 18:00 或每次提交后')
  const base = { name: input.slice(0,80), workspace, trigger, budget: { ...defaults } }
  if (/草稿|插件/.test(input)) {
    const choices = plugins.filter(p => !p.unavailable &&
      (input.includes(p.id) || (/草稿/.test(input) && /draft|草稿/i.test(p.name + p.description))))
    if (choices.length !== 1) throw Error('请在动作列表中选择已启用且依赖完整的插件')
    const { id, version, name } = choices[0]!
    return { ...base, action: { kind: 'plugin', id, version, name, input: '' } }
  }
  if (/检查|测试|test/i.test(input)) return { ...base, action: { kind: 'check',
    command: [...checks].reverse().find(c => input.includes(c)) ?? 'node --test' } }
  if (/摘要|总结|变更|日报|汇总/.test(input)) return { ...base, action: { kind: 'summary' } }
  throw Error('请选择工作摘要、项目检查或已启用的插件动作')
}

export function describe(t: Trigger) {
  switch (t.kind) {
    case 'calendar':
      return (t.days.length === 7 ? '每天' : t.days.map(x => '周' + weekday[x]).join('、')) + ' ' + t.time + ' · 本地时间'
    case 'interval': return '每 ' + t.minutes + ' 分钟'
    case 'once': return new Date(t.at).toLocaleString()
    case 'manual': return '手动运行'
    case 'commit': return 'Git HEAD 变化（含切换分支）'
    case 'file': return '文件变化 · ' + t.path
    case 'after': return '上游完成 · ' + t.rule
  }
}
