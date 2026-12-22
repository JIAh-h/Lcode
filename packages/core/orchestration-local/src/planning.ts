import { lstat, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { normalizePath } from '@lcode/util'
import { outside, snapshot } from './acceptance.ts'
import { parseRecord } from './evidence.ts'
import { affectedPackages, isTestFile, owners, vitestFiles } from './workspace.ts'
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

async function packageManager(root: string, dir: string, declared: unknown) {
  const manager = typeof declared === 'string' && /^(pnpm|npm|yarn)@/.exec(declared)?.[1]
  if (manager) return manager
  for (const base of dir ? [dir, ''] : ['']) {
    for (const [file, tool] of [['pnpm-lock.yaml', 'pnpm'], ['yarn.lock', 'yarn'], ['package-lock.json', 'npm']] as const) {
      if ((await snapshot(root, normalizePath(join(base, file)), false)).state === 'exists') return tool
    }
  }
  return 'npm'
}

// 只为明确的 Vitest 全仓脚本生成目录过滤参数。任意封装脚本未必转发参数。
async function rootVitest(root: string) {
  const manifest = await snapshot(root, 'package.json', true)
  if (manifest.state !== 'read') return
  const pkg = parseRecord(manifest.data.toString('utf8'))
  if ((pkg.scripts as { test?: unknown } | undefined)?.test !== 'vitest run') return
  const manager = await packageManager(root, '', pkg.packageManager)
  return manager === 'npm' ? 'npm test -- ' : manager + ' test '
}

/** 变更包和反向依赖一并规划。测试文件本身只归属最近的包，不能沿依赖链传播证据。 */
export async function modulePlan(
  root: string, paths: readonly string[], commands: Iterable<string> = [],
  suites: ReadonlyMap<string, ReadonlySet<string>> = new Map(),
) {
  const warnings = new Set<string>()
  const { affected, via } = await affectedPackages(root, paths, warnings)
  const checks = new Map<string, string>()
  const filters = new Map<string, Set<string>>()
  let vitest: ReturnType<typeof rootVitest> | undefined
  for (const [dir, pkg] of affected) {
    const test = pkg.scripts?.test
    if (test === undefined && pkg.name) {
      const runner = await (vitest ??= rootVitest(root))
      if (runner) {
        const files = await vitestFiles(root, dir, warnings)
        if (files.size) {
          filters.set(dir, files)
          checks.set(dir, runner + dir + '/')
        }
      }
      continue
    }
    if (typeof test !== 'string' || !test.trim() || test.includes('no test specified')) continue
    const prefix = await packageManager(root, dir, pkg.packageManager)
    const tool = prefix === 'pnpm' ? 'pnpm --dir' : prefix === 'yarn' ? 'yarn --cwd' : 'npm --prefix'
    checks.set(dir, tool + ' ' + dir + ' test')
  }
  const missing = new Map(checks)
  const files: string[] = []
  for (const cmd of commands) {
    const reported = suites.get(cmd)
    if (reported) {
      for (const [dir, tests] of filters) {
        if ([...tests].every(file => reported.has(file))) missing.delete(dir)
      }
    }
    const match = /^(?:pnpm --dir|npm --prefix|yarn --cwd) (\S+) test$/.exec(cmd)
    if (match) {
      const dir = match[1]!
      if (affected.get(dir)?.scripts?.test) missing.delete(dir)
    }
    if (cmd.startsWith('node --test ')) {
      const args = cmd.slice('node --test '.length).split(' ')
      if (args.every(arg => !arg.startsWith('-') && !outside(arg))) files.push(...args.filter(isTestFile))
    }
  }
  for (const dir of (await owners(root, files, warnings)).keys()) missing.delete(dir)
  // 同一 Vitest 入口可分批运行。每批仍需逐文件核对实际执行报告。
  const suggestions: string[] = []
  const runner = await vitest
  let batch = ''
  for (const [dir, cmd] of missing) {
    if (!filters.has(dir)) { suggestions.push(cmd); continue }
    if (batch && batch.length + dir.length + 2 > 1024) {
      suggestions.push(batch)
      batch = ''
    }
    batch = batch ? batch + ' ' + dir + '/' : runner + dir + '/'
  }
  if (batch) suggestions.push(batch)
  return { checks, missing, suggestions, via, warnings: [...warnings] }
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
      const manager = await packageManager(root, '', pkg?.packageManager)
      for (const key of ['test', 'verify', 'check', 'typecheck', 'lint', 'build']) {
        const script = pkg?.scripts?.[key]
        if (typeof script === 'string' && script.trim() && !script.includes('no test specified')) {
          const plainNode = key === 'test' && script.trim() === 'node --test' && !pkg.scripts.pretest && !pkg.scripts.posttest
          result.push(plainNode ? 'node --test' : manager + (key === 'test' ? ' ' : ' run ') + key)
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
