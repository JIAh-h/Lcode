import assert from 'node:assert/strict'
import { parsePort } from './port.mjs'

for (const value of ['1', '0080', '65535', '8080']) assert.equal(parsePort(value), Number(value))
for (const value of ['0', '65536', '1e3', '3.14', '0x20', '+42', '-1', '', ' 42', '７', undefined, 42, ['30']]) {
  assert.equal(parsePort(value, 7000), 7000)
  assert.equal(parsePort(value), 3000)
}
