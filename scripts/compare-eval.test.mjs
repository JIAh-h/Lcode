import test from 'node:test'
import assert from 'node:assert/strict'
import { compare } from './compare-eval.mjs'

const row = { id: 'a', passed: true, inputTokens: 100, outputTokens: 25, durationMs: 300, toolCalls: 2 }
const base = { suite: 'fixture-a', model: 'fixture-model', dryRun: false, results: [row, { ...row, id: 'b', passed: false }] }

test('按题目编号对齐，汇总退步和新增误报', () => {
  const diff = compare(base, { ...base, results: [
    { ...row, id: 'b' }, { ...row, passed: false, falseCompletion: true, taskProgress: { repairs: 1 } },
  ] })
  assert.deepEqual(diff.regressions, ['a'])
  assert.deepEqual(diff.improvements, ['b'])
  assert.deepEqual(diff.newFalseCompletions, ['a'])
  assert.equal(diff.after.repairs, 1)
  assert.equal(diff.after.tokens, 250)
})

test('拒绝题库、模型、运行模式不一致或重复的题号', () => {
  for (const change of [{ suite: 'b' }, { dryRun: true }, { model: 'other' }, { results: [row, row] }]) {
    assert.throws(() => compare(base, { ...base, ...change }))
  }
})

test('按缓存拆分计费，用量缺失时不报告虚假的零成本', () => {
  const complete = { ...base, results: [{ ...row, cachedInput: 80, requests: 1, missingCache: 0, missingUsage: 0 }] }
  const missing = { ...base, results: [row] }
  const diff = compare(complete, missing, [2, 0.04, 8])
  assert.equal(diff.before.estimatedCost, (40 + 3.2 + 200) / 1e6)
  assert.equal(diff.after.estimatedCost, null)
  assert.throws(() => compare(complete, complete, [1, 2]))
})
