import { describe, expect, it } from 'vitest'
import { appendAuditAppendix, auditSummary, extractIdentifiers } from './audit.ts'

describe('摘要标识符校验', () => {
  it('抽取文件路径、错误码、locator 与关键数字', () => {
    const text = [
      '检查 packages/core/agent-loop/src/engine.ts 里的实现。',
      '报错 EL-CONTEXT_OVERFLOW 由 request 路径转换。',
      '外置内容用 lcode://spill/abc123 取回。',
      '阈值是 12_000 字符，占用到 90% 时触发。',
    ].join('\n')

    const ids = extractIdentifiers(text)
    expect(ids).toContain('packages/core/agent-loop/src/engine.ts')
    expect(ids).toContain('EL-CONTEXT_OVERFLOW')
    expect(ids).toContain('lcode://spill/abc123')
    expect(ids).toContain('12_000')
    expect(ids).toContain('90%')
  })

  it('不把普通词与外部 URL 当成必须保留项', () => {
    const ids = extractIdentifiers('README 里写了 OK，参考 https://example.com/a/b 的说明。')
    expect(ids).not.toContain('README')
    expect(ids.some((id) => id.startsWith('http'))).toBe(false)
  })

  it('覆盖率：摘要保留的算 covered，漏掉的算 missing', () => {
    const original = '改 packages/fs/tool-fs/src/tools.ts，错误码 EC-CONFLICT，阈值 12_000。'
    const summary = '修改了 `packages/fs/tool-fs/src/tools.ts`，阈值 12_000。'
    const audit = auditSummary(original, summary)
    expect(audit.covered).toContain('packages/fs/tool-fs/src/tools.ts')
    expect(audit.covered).toContain('12_000')
    expect(audit.missing).toContain('EC-CONFLICT')
  })

  it('缺失项按长度排序并限量，避免附录盖过正文', () => {
    const original = Array.from({ length: 30 }, (_, i) => `packages/p${i}/src/file${i}.ts`).join(' ')
    const audit = auditSummary(original, '没有覆盖任何路径', 5)
    expect(audit.missing).toHaveLength(5)
    // 长度递减（保留更具体的）
    const lengths = audit.missing.map((id) => id.length)
    expect([...lengths].sort((a, b) => b - a)).toEqual(lengths)
  })

  it('附录只列缺失项；全covered时不追加', () => {
    expect(appendAuditAppendix('摘要正文', [])).toBe('摘要正文')
    const withAppendix = appendAuditAppendix('摘要正文', ['a.ts', 'EC-X'])
    expect(withAppendix).toContain('原文另含')
    expect(withAppendix).toContain('`a.ts`')
    expect(withAppendix).toContain('`EC-X`')
    // 附录在正文之后
    expect(withAppendix.indexOf('摘要正文')).toBeLessThan(withAppendix.indexOf('原文另含'))
  })
})
