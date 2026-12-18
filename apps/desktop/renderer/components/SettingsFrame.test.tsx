import { describe, expect, it } from 'vitest'
import { matchingSettings } from './SettingsFrame.tsx'
import { preferences } from '../store/appearance.ts'

describe('设置导航', () => {
  const ids = (q: string) => matchingSettings(q).flatMap(group => group.items.map(item => item[0]))
  it('空筛选保留全部分区，不重复展示', () => {
    expect(ids('  ')).toHaveLength(17)
    expect(new Set(ids('')).size).toBe(17)
  })
  it('支持分组、用途、英文别名和组合查询', () => {
    expect(ids('沙箱')).toEqual(['perm'])
    expect(ids(' API   Key ')).toEqual(['providers', 'webSearch'])
    expect(ids('模型 embedding')).toEqual(['providers'])
    expect(ids('WORKSPACE trust')).toEqual(['trust'])
    expect(ids('权限')).toContain('network')
    expect(ids('unknown-zz')).toEqual([])
  })
  it('只恢复有效的本地偏好，忽略损坏数据和任意 CSS', () => {
    expect(preferences({ theme: 'system', cb: true, size: '大', name: ' Luna ' })).toMatchObject({
      theme: 'system', cb: true, size: '大', name: 'Luna',
    })
    expect(preferences({ theme: 'broken', mono: 'bad;', accent: 'url(x)', cb: 'on' })).toEqual(preferences(null))
  })
})
