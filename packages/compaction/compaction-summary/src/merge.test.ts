import { describe, expect, it } from 'vitest'
import { checkpointBody, collectMergeFacts, isCheckpointText } from './merge.ts'

const NEW_CHECKPOINT = `This is an automatically generated checkpoint condensing an earlier span of the conversation to free up context.

<compacted-summary>
## 用户目标与约束
- 重构 auth 模块。
</compacted-summary>`

const OLD_CHECKPOINT = '[Conversation summary]\n## 旧目标\n- 修一个 bug。'

describe('多轮压缩的检查点识别', () => {
  it('认得新格式（<compacted-summary> 标签）', () => {
    expect(isCheckpointText(NEW_CHECKPOINT)).toBe(true)
    expect(checkpointBody(NEW_CHECKPOINT)).toContain('重构 auth 模块')
  })

  it('认得旧格式（[Conversation summary] 前缀）', () => {
    expect(isCheckpointText(OLD_CHECKPOINT)).toBe(true)
    expect(checkpointBody(OLD_CHECKPOINT)).toContain('修一个 bug')
  })

  it('普通消息不算检查点', () => {
    expect(isCheckpointText('请检查一下这个文件')).toBe(false)
    expect(checkpointBody('请检查一下这个文件')).toBeUndefined()
  })

  it('标签剥掉前导语，只返回正文', () => {
    const body = checkpointBody(NEW_CHECKPOINT)!
    expect(body).not.toContain('automatically generated checkpoint')
    expect(body).not.toContain('<compacted-summary>')
    expect(body.startsWith('## 用户目标与约束')).toBe(true)
  })
})

describe('多轮压缩的合并事实', () => {
  it('首次压缩：没有旧检查点', () => {
    const facts = collectMergeFacts(['普通消息一', '普通消息二'], 500)
    expect(facts.priorCheckpoints).toBe(0)
    expect(facts.priorChars).toBe(0)
    expect(facts.shrinkChars).toBe(-500)
  })

  it('第二次压缩吞掉一个旧检查点', () => {
    const facts = collectMergeFacts(['普通消息', NEW_CHECKPOINT], 200)
    expect(facts.priorCheckpoints).toBe(1)
    expect(facts.priorChars).toBeGreaterThan(0)
  })

  it('兼容旧格式检查点', () => {
    const facts = collectMergeFacts([OLD_CHECKPOINT], 100)
    expect(facts.priorCheckpoints).toBe(1)
  })

  it('多次压缩：统计多个旧检查点', () => {
    const facts = collectMergeFacts([NEW_CHECKPOINT, '中间消息', OLD_CHECKPOINT], 300)
    expect(facts.priorCheckpoints).toBe(2)
  })

  it('shrinkChars 为负说明新摘要比旧检查点更长（可能是在叠加）', () => {
    const facts = collectMergeFacts([NEW_CHECKPOINT], 999_999)
    expect(facts.shrinkChars).toBeLessThan(0)
  })
})
