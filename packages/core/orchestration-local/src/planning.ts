import { lstat, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { SessionEvent, TaskSpec, TaskReview } from '@lcode/session'

type Budget = NonNullable<TaskSpec['budget']>

/** 费用和单价使用同一币种，单价按每百万 token 计，不猜测供应商折扣。 */
export function parseBudget(value: string): Budget {
  const fields = value.trim().split(/\s+/)
  const nums = fields.map(Number)
  if (![2, 5].includes(nums.length) || fields.some(f => !/^\d+(?:\.\d+)?$/.test(f)) ||
      nums.some(n => !Number.isFinite(n) || n > 1e9 || n < 0) ||
      !Number.isSafeInteger(nums[0]) || !Number.isSafeInteger(nums[1]) || !nums[0] || !nums[1] ||
      (nums.length === 5 && (!nums[2] || (!nums[3] && !nums[4])))) {
    throw new Error('/budget 需要正整数秒数、Token 上限，可再填写费用上限、每百万输入和输出单价')
  }
  return { seconds: nums[0]!, tokens: nums[1]!, ...(nums.length === 5
    ? { cost: nums[2]!, inputRate: nums[3]!, outputRate: nums[4]! } : {}) }
}

// 续跑仅统计该任务各回合实际耗时，不计用户离开时的等待时间。
export function taskUsage(events: readonly SessionEvent[], budget?: Budget): NonNullable<TaskReview['usage']> {
  let elapsedMs = 0, input = 0, output = 0, tokens = 0
  let incomplete = false
  let start: number | undefined
  for (const event of events) {
    if (event.type === 'turn/start') start = event.time
    if (event.type === 'turn/end' && start !== undefined) {
      elapsedMs += Math.max(0, event.time - start)
      start = undefined
    }
    if (event.type !== 'assistant/message') continue
    const u = event.data.usage
    if (!u || !Number.isFinite(u.input) || !Number.isFinite(u.output) || u.input < 0 || u.output < 0) {
      incomplete = true
      continue
    }
    input += u.input
    output += u.output
    tokens += Math.max(u.input + u.output, u.total ?? 0)
  }
  if (start !== undefined) elapsedMs += Math.max(0, Date.now() - start)
  return { elapsedMs, tokens, incomplete, ...(budget?.cost !== undefined
    ? { cost: (input * budget.inputRate! + output * budget.outputRate!) / 1e6 } : {}) }
}

export function budgetReason(usage: ReturnType<typeof taskUsage>, budget: Budget) {
  if (usage.incomplete) return '模型未提供完整用量，无法继续核算预算'
  if (usage.elapsedMs >= budget.seconds * 1000) return '任务时间预算已用尽'
  if (usage.tokens >= budget.tokens) return '任务 Token 预算已用尽'
  if (budget.cost !== undefined && usage.cost! >= budget.cost) return '任务预估费用预算已用尽'
  return undefined
}

// 仅检查可信项目根的普通文件。绝不把仓库中的脚本内容拼入模型请求。
export async function discoverChecks(root: string): Promise<string[]> {
  const regular = async (name: string) => {
    const stat = await lstat(join(root, name)).catch(() => undefined)
    return stat?.isFile() && stat.nlink === 1 && stat.size <= 512 * 1024
  }
  const result: string[] = []
  if (await regular('package.json')) {
    try {
      const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
      const manager = await regular('pnpm-lock.yaml') ? 'pnpm' : await regular('yarn.lock') ? 'yarn' : 'npm'
      for (const key of ['test', 'typecheck', 'lint', 'build']) {
        const script = pkg?.scripts?.[key]
        if (typeof script === 'string' && script.trim() && !script.includes('no test specified')) {
          result.push(manager + (key === 'test' ? ' ' : ' run ') + key)
        }
      }
    } catch { /* 配置无效时继续探测其他技术栈 */ }
  }
  if (await regular('Cargo.toml')) result.push('cargo test')
  if (await regular('go.mod')) result.push('go test ./...')
  if (await regular('pytest.ini') || await regular('pyproject.toml')) result.push('python -m pytest')
  return result
}

/** 跳过任务间的闲聊，不把其他回合的测试、用量或文件变更算作当前任务证据。 */
export function taskHistory(log: readonly SessionEvent[], origin: number) {
  const selected = new Set<number>()
  for (const e of log) if (e.type === 'task/started' && e.data.originTurn === origin) selected.add(e.data.turn)
  let keep = false
  return log.filter(e => {
    if (e.type === 'turn/start') keep = selected.has(e.data.turn)
    return keep
  })
}

export function lastTaskLog(log: readonly SessionEvent[]) {
  const at = log.findLastIndex(e => e.type === 'task/started')
  if (at < 0) return []
  const end = log.findIndex((e, i) => i > at && e.type === 'turn/start')
  return end < 0 ? log : log.slice(0, end)
}
