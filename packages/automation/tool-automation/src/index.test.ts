import { it, expect } from 'vitest'
import { propose } from './index.ts'

it('常用中文计划只返回草案，无法识别不自动开启', () => {
  expect(propose('每个工作日 18:00 汇总项目变更','dir')).toMatchObject({
    action:{kind:'summary'}, trigger:{kind:'calendar',days:[1,2,3,4,5],time:'18:00'} })
  expect(propose('每周一下午3点运行 pnpm test','dir')).toMatchObject({
    action:{kind:'check',command:'pnpm test'},trigger:{days:[1],time:'15:00'} })
  expect(propose('提交后运行测试','dir').trigger.kind).toBe('commit')
  expect(propose('当 README.md 文件发生变化时帮我做一下变更摘要','dir')).toMatchObject({
    trigger:{kind:'file',path:'README.md'}, action:{kind:'summary'} })
  expect(()=>propose('部署到线上','dir')).toThrow()
  expect(()=>propose('每天 16:00 生成发布草稿','dir')).toThrow()
})
