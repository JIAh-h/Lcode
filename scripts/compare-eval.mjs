import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

function summary(results, rates) {
  const sum = fn => results.reduce((total, item) => total + fn(item), 0)
  const input = sum(r => r.inputTokens)
  const output = sum(r => r.outputTokens)
  const cached = sum(r => r.cachedInput ?? 0)
  const complete = results.every(r => r.missingUsage === 0 && r.missingCache === 0 && r.requests > 0 &&
    [r.cachedInput, r.inputTokens, r.outputTokens].every(x => Number.isSafeInteger(x) && x >= 0) && r.cachedInput <= r.inputTokens)
  return {
    tasks: results.length,
    passed: sum(r => Number(r.passed)),
    falseCompletions: sum(r => Number(r.falseCompletion === true)),
    repairs: sum(r => r.taskProgress?.repairs ?? 0),
    verified: sum(r => Number(r.taskProgress?.status === 'passed')),
    tokens: input + output,
    input, output, cached: complete ? cached : null,
    ...(rates ? { estimatedCost: complete
      ? ((input - cached) * rates[0] + cached * rates[1] + output * rates[2]) / 1e6 : null } : {}),
    toolCalls: sum(r => r.toolCalls),
    durationMs: sum(r => r.durationMs),
  }
}

export function compare(before, after, rates) {
  if (rates && (rates.length !== 3 || rates.some(x => !Number.isFinite(x) || x < 0))) {
    throw Error('单价依次为每百万未命中输入、命中输入、输出，须为非负数')
  }
  if (!before.suite || before.suite !== after.suite || before.dryRun !== after.dryRun ||
      !before.model || before.model === 'unknown' || before.model !== after.model) {
    throw Error('必须使用相同的评测集、运行模式和模型')
  }
  const baseline = new Map(before.results.map(r => [r.id, r]))
  if (!baseline.size || baseline.size !== before.results.length || baseline.size !== after.results.length ||
      new Set(after.results.map(r => r.id)).size !== baseline.size || after.results.some(r => !baseline.has(r.id))) {
    throw Error('任务编号缺失或重复')
  }
  return {
    mode: before.dryRun ? '参考解自检' : '真实模型',
    model: before.model,
    ...(rates ? { rates } : {}),
    before: summary(before.results, rates),
    after: summary(after.results, rates),
    regressions: after.results.filter(r => baseline.get(r.id).passed && !r.passed).map(r => r.id),
    improvements: after.results.filter(r => !baseline.get(r.id).passed && r.passed).map(r => r.id),
    newFalseCompletions: after.results.filter(r => !baseline.get(r.id).falseCompletion && r.falseCompletion).map(r => r.id),
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [a, b, ...rates] = process.argv.slice(2)
  if (!a || !b) throw Error('用法 node scripts/compare-eval.mjs baseline.json candidate.json')
  const read = path => JSON.parse(readFileSync(path, 'utf8'))
  const report = compare(read(a), read(b), rates.length ? rates.map(Number) : undefined)
  console.log(JSON.stringify(report, null, 2))
  if (report.regressions.length || report.newFalseCompletions.length) process.exitCode = 1
}
