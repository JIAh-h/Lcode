import { describe, expect, it } from 'vitest'
import type { SessionEvent } from '@lcode/session'
import { conversationApproach, conversationGuidance } from './conversation.ts'

const event = (type: string, data: unknown = {}) => ({ type, data }) as SessionEvent
const user = (content: unknown) => event('user/message', { content })
const start = [user('当前项目使用什么架构？'), event('request/header')]
const search = (name: string, meta: unknown, body = '', isError = false) => [
  event('tool/call', { name, callId: 'x' }),
  event('tool/result', { meta, message: { toolCallId: 'x', content: body, isError } }),
]
const empty = search('grep', { matches: [] })
const repeated = [...start, ...empty, ...empty, ...empty]
const nudge = '没有获得新的匹配内容'

describe('会话证据范围', () => {
  it.each([
    ['你好', 'direct'], ['什么是微服务？', 'direct'], ['你觉得刚才的方案合理吗？', 'context'],
    ['什么是文件系统？', 'direct'], ['TCP/IP 是什么？', 'direct'], ['刚才的项目方案呢？', 'context'],
    ['解释一下 src/main.ts', 'project'],
    ['当前项目使用什么架构？', 'project'], ['帮我修复登录白屏', 'work'], ['全面审查当前项目', 'review'],
    ['全面检查当前项目并修复错误', 'work'], ['继续', 'work'], ['按这个方案执行', 'work'],
    ['/task 处理登录', 'work'], ['再说详细一点', 'auto'],
  ])('%s → %s', (text, expected) => {
    expect(conversationApproach(text)).toBe(expected)
  })

  it('按本次文字选方向，遇到图片、已有请求、轮次边界就不再追加', () => {
    expect(conversationGuidance([user(' 你好 ')])).toContain('优先直接回答')
    expect(conversationGuidance([user([{ type: 'text', text: '当前项目' }, { type: 'text', text: '怎么实现？' }])])).toContain('复用已有证据')
    expect(conversationGuidance([user([{ type: 'image' }])])).toBe('')
    expect(conversationGuidance([])).toBe('')
    expect(conversationGuidance(start)).toBe('')
    expect(conversationGuidance([...repeated, event('turn/end')])).toBe('')
    expect(conversationGuidance([...repeated, event('turn/start')])).toBe('')
    expect(conversationGuidance([...repeated, user('刚才的方案呢？')])).toContain('已有对话')
  })

  it('仅连续三次无新增信息才提示，新增内容会重新计数', () => {
    expect(conversationGuidance([...start, ...empty, ...empty])).toBe('')
    expect(conversationGuidance(repeated)).toContain(nudge)
    const path = search('glob', { paths: ['a'] })
    const lines = (text: string) => search('grep', { matches: [{ path: 'a', line: 2, text }] })
    expect(conversationGuidance([...repeated, ...path])).toBe('')
    expect(conversationGuidance([...start, ...path, ...path, ...empty, ...path])).toContain(nudge)
    expect(conversationGuidance([...start, ...lines('a'), ...lines('a'), ...empty, ...lines('b')])).toBe('')
    const code = (score: number) => search('code_search', undefined,
      JSON.stringify({ results: [{ path: 'a', startLine: 2, snippet: 'a', score }] }))
    expect(conversationGuidance([...start, ...code(1), ...code(2), ...lines('a'), ...code(3)])).toContain(nudge)
  })

  it('缺失、部分成功、非搜索和错误不计为无匹配，也不沿用上次的判断', () => {
    for (const interruption of [
      search('read', {}), search('grep', undefined, 'invalid'), search('glob', { paths: [null] }),
      search('grep', { matches: [], skipped: 1 }), search('grep', { matches: [], truncated: true }),
      search('grep', {}, '', true), [empty[0]!], [empty[1]!],
      [event('tool/call', { name: 'grep', callId: 'y' }), empty[1]!],
      [empty[0]!, event('tool/result', { error: {}, message: { toolCallId: 'x' } })],
    ]) expect(conversationGuidance([...repeated, ...interruption])).toBe('')
  })
})
