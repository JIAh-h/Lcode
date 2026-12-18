import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parsePort } from './port.mjs'

test('配置端口和非法值', () => {
  assert.equal(parsePort('8080'), 8080)
  assert.equal(parsePort('65536', 7000), 7000)
  assert.equal(parsePort('3.14'), 3000)
})
