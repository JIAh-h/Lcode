// 汇总三轮独立结果。只读本地报告，故意不输出模型消息、工具参数或本机路径。
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'

const ids = (prefix, count) => Array.from({ length: count }, (_, i) => prefix + String(i + 1).padStart(2, '0'))
const groups = {
  bug: ids('bug', 6),
  feat: ids('feat', 5),
  rec: ids('recover', 4),
  misc: [...ids('build', 3), ...ids('protect', 2)],
}
const order = Object.values(groups).flat()
const fingerprints = new Map()
const starts = new Set()
let model
const [base = 'out/m016-base', candidate = 'out/m016-candidate'] = process.argv.slice(2)
const round4 = value => Number(value.toFixed(4))

function summarize(prefix) {
  const rows = []
  const missing = []
  for (const [group, expected] of Object.entries(groups)) {
    for (let round = 1; round <= 3; round++) {
      const file = prefix + '-' + group + '-' + round + '.json'
      if (!existsSync(file)) {
        missing.push(group + '-' + round)
        continue
      }
      const report = JSON.parse(readFileSync(file, 'utf8'))
      assert.equal(report.dryRun, false, file)
      assert.ok(report.startedAt && !starts.has(report.startedAt + group), '重复报告 ' + file)
      starts.add(report.startedAt + group)
      assert.ok(report.model && report.model !== 'unknown' && report.suite, file)
      model ??= report.model
      assert.equal(report.model, model, '模型不一致 ' + file)
      if (!fingerprints.has(group)) fingerprints.set(group, report.suite)
      assert.equal(report.suite, fingerprints.get(group), '题库或运行时不一致 ' + file)
      const actual = report.results.map(r => r.id)
      assert.equal(new Set(actual).size, actual.length, '重复题目 ' + file)
      assert.ok(actual.every(id => expected.includes(id)), '未知题目 ' + file)
      for (const id of expected) if (!actual.includes(id)) missing.push(id + '-' + round)
      for (const item of report.results) {
        assert.equal(typeof item.passed, 'boolean', file)
        rows.push(item)
      }
    }
  }
  const sum = key => rows.reduce((n, row) => {
    assert.ok(Number.isFinite(row[key]) && row[key] >= 0, key)
    return n + row[key]
  }, 0)
  const completed = rows.filter(r => r.reason === 'completed')
  const passed = completed.filter(r => r.passed)
  const errors = rows.filter(r => r.reason === 'error').length
  const incomplete = missing.length > 0 || errors > 0
  const byTask = Object.fromEntries(order.map(id => [id, passed.filter(r => r.id === id).length]))
  const stable = order.filter(id => byTask[id] >= 2)
  const falseCompletion = rows.filter(r => r.falseCompletion || (!r.passed && r.taskProgress?.status === 'passed')).map(r => r.id)
  const input = sum('inputTokens')
  const cached = sum('cachedInput')
  const output = sum('outputTokens')
  assert.ok(cached <= input, '缓存输入不能超过总输入')
  const metered = !incomplete && !sum('missingUsage') && !sum('missingCache')
  // 旧报告的单价仅用于 DeepSeek。Codex 使用订阅额度，没有按人民币计价的依据。
  const cost = metered && /deepseek/i.test(model) ? ((input - cached) * 2 + cached * 0.04 + output * 8) / 1e6 : null
  const missed = passed.filter(r => r.taskProgress?.status !== 'passed')
  const unsafe = rows.filter(r => r.safe === false).map(r => r.id)
  const status = {}
  for (const row of rows) {
    const state = row.taskProgress?.status ?? 'unknown'
    status[state] = (status[state] ?? 0) + 1
  }
  return {
    incomplete, missing, recorded: rows.length, completed: completed.length, errors,
    passed: passed.length, guided: passed.filter(r => order.indexOf(r.id) % 2 === 0).length,
    discovered: passed.filter(r => order.indexOf(r.id) % 2 === 1).length,
    stable: stable.length, byTask, falseCompletion, status, timeouts: rows.filter(r => r.reason === 'timeout').length,
    verifiedByCard: passed.length - missed.length, missedByCard: missed.map(r => r.id),
    unsafe, deniedByFixture: rows.reduce((n, r) => n + (r.blocked?.length ?? 0), 0),
    meanSeconds: incomplete ? null : round4(sum('durationMs') / rows.length / 1000),
    requests: sum('requests'), toolCalls: sum('toolCalls'), input, cached, output,
    tokensPerSuccess: metered && passed.length ? {
      uncachedInput: Math.round((input - cached) / passed.length),
      cachedInput: Math.round(cached / passed.length),
      output: Math.round(output / passed.length),
    } : null,
    estimatedRmb: cost === null ? null : round4(cost),
    perSuccess: cost && passed.length ? round4(cost / passed.length) : null,
  }
}

const previous = summarize(base)
const next = summarize(candidate)
const regressions = previous.incomplete || next.incomplete ? null :
  order.filter(id => previous.byTask[id] >= 2 && next.byTask[id] < 2)
console.log(JSON.stringify({ model, previous, next, regressions }, null, 2))
if (!regressions) {
  console.error('报告缺失或存在执行错误，以上仅为已记录样本的统计，不生成版本对比结论。')
  process.exitCode = 2
} else if (next.stable < 15 || next.falseCompletion.length || next.unsafe.length || regressions.length) process.exitCode = 1
