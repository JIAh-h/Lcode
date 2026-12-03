import { describe, expect, it } from 'vitest'
import { compactionThreshold, shouldCompact } from './compaction-threshold.ts'

describe('自动压缩阈值', () => {
  it('常规窗口：取「85% 比例」与「窗口−输出−余量」中较小者', () => {
    // W=128K，O 未知→按 5% 估(6400)，B=max(8192, 6400)=8192
    // 85% = 108800；W−O−B = 128000−6400−8192 = 113408  → 取 108800
    expect(compactionThreshold(128_000)).toBe(108_800)
  })

  it('输出预留很大时，按「窗口−输出−余量」压低阈值', () => {
    // W=128K，O=30000，B=8192 → 128000−30000−8192 = 89808 < 108800
    expect(compactionThreshold(128_000, 30_000)).toBe(89_808)
  })

  it('小窗口不会被 65K 这种绝对余量压死（与 DSH 的差异）', () => {
    // W=32K：85% = 27200；B=max(8192, 1600)=8192，O=1600
    // W−O−B = 32000−1600−8192 = 22208  → 取 22208
    const t = compactionThreshold(32_000)
    expect(t).toBe(22_208)
    // 关键：仍留出了可观空间，而不是被压到 0
    expect(t!).toBeGreaterThan(20_000)
  })

  it('极小窗口不会返回负数', () => {
    // W=8K：85%=6800；O=400，B=8192 → 8000−400−8192 = −592 → 取 0
    expect(compactionThreshold(8_000)).toBe(0)
  })

  it('非法窗口返回 undefined', () => {
    expect(compactionThreshold(0)).toBeUndefined()
    expect(compactionThreshold(-1)).toBeUndefined()
    expect(compactionThreshold(Number.NaN)).toBeUndefined()
    expect(compactionThreshold(Number.POSITIVE_INFINITY)).toBeUndefined()
  })

  it('shouldCompact 用 >= 判定，与阈值函数一致', () => {
    const threshold = compactionThreshold(128_000)!
    expect(shouldCompact(threshold - 1, 128_000)).toBe(false)
    expect(shouldCompact(threshold, 128_000)).toBe(true)
    expect(shouldCompact(threshold + 1, 128_000)).toBe(true)
  })

  it('窗口未知时不触发压缩', () => {
    expect(shouldCompact(999_999, 0)).toBe(false)
  })

  it('比旧的固定 90% 更早触发（防溢出）', () => {
    // 旧：128000 × 0.9 = 115200
    // 新：108800 —— 提前约 6400 token 触发，正好是输出预留的量
    expect(compactionThreshold(128_000)!).toBeLessThan(128_000 * 0.9)
  })
})
