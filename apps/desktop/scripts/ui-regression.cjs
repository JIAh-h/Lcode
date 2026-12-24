// Offline, data-only playback. The caller pins the target to its own disposable fixture.
const assert = require('node:assert/strict')
const cases = require('../../../evals/ui/cases.json')

module.exports = async function replay(runner, platform, target) {
  const selected = cases.filter(test => test.platform === platform)
  assert.equal(selected.length, platform === 'web' ? 10 : 8)
  const failures = []
  for (const [index, test] of selected.entries()) {
    const req = { sessionId:'regression', callId:platform + index, signal:AbortSignal.timeout(25000) }
    try {
      const run = runner.run({ target, mobile:test.mobile, steps:test.steps },req)
      if (test.expect === 'blocked') {
        await assert.rejects(run, /多个控件|不可操作|Unavailable control|Ambiguous target/)
      } else {
        const { proof } = await run
        assert.equal(proof.status,test.expect,JSON.stringify(proof.entries))
        if (test.expect === 'failed') assert.equal(proof.entries.at(-1).ok,false)
        else assert.equal(proof.entries.length,test.steps.length)
        for (const entry of proof.entries) if (entry.op === 'screenshot') assert.ok(entry.image?.bytes)
      }
      console.log(platform, index + 1, test.name, test.expect, 'OK')
    } catch (error) {
      failures.push(test.name)
      console.error(platform, test.name, error)
    }
  }
  console.log(platform, 'regression', selected.length - failures.length, '/', selected.length)
  assert.deepEqual(failures,[])
}
