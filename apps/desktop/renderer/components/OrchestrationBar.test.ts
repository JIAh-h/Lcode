import { describe, expect, it } from 'vitest'
import { workerAcceptance } from './OrchestrationBar.tsx'

describe('workerAcceptance', () => {
  it('将旧版已完成记录显示为待验收', () => {
    expect(workerAcceptance({ outcome: 'completed' })).toEqual({
      status: 'unverified',
      reasons: ['此记录没有任务验收结果'],
    })
  })

  it('保留显式验收结果和原因', () => {
    expect(workerAcceptance({
      outcome: 'completed',
      acceptance: { status: 'failed', reasons: ['目标文件不存在'] },
    })).toEqual({ status: 'failed', reasons: ['目标文件不存在'] })
  })

  it('不为非完成任务虚构验收状态', () => {
    expect(workerAcceptance({ outcome: 'failed' })).toEqual({ status: undefined, reasons: [] })
  })
})
