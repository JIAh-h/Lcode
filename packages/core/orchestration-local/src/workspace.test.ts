import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { normalizePath } from '@lcode/util'
import { modulePlan } from './planning.ts'
import { vitestFiles } from './workspace.ts'

let root: string
const file = (name: string, data = '') => writeFile(normalizePath(join(root, name)), data)
const pkg = async (dir: string, data: object) => {
  await mkdir(join(root, dir), { recursive: true })
  await file(dir + '/package.json', JSON.stringify(data))
}
const scripts = { test: 'node --test' }

beforeEach(async () => {
  root = normalizePath(await mkdtemp(join(tmpdir(), 'lcode-graph-')))
  await pkg('pkgs/core', { name: '@demo/core', scripts })
})
afterEach(async () => { await rm(root, { recursive: true, force: true }) })

it('pnpm 递归声明按最近包验收，跳过排除项、链接、无关包和依赖环，开发与可选依赖只计算一次', async () => {
  await file('pnpm-workspace.yaml', 'packages:\n  - "pkgs/**"\n  - "!pkgs/skip/**"\n  - "!pkgs/ignored"\n  - "./apps/*/"\n')
  await file('pnpm-lock.yaml')
  await pkg('pkgs/core', { name: '@demo/core', scripts, dependencies: { ui: 'workspace:*' } })
  await pkg('pkgs/lib/shared', { name: 'shared', peerDependencies: { '@demo/core': '*' } })
  const app = { name: 'ui', scripts, devDependencies: { shared: '*' }, optionalDependencies: { shared: '*' } }
  await pkg('apps/ui', app)
  for (const dir of ['pkgs/skip/sub', 'pkgs/ignored', 'pkgs/node_modules/other', 'unlisted']) await pkg(dir, app)
  await symlink(join(root, 'unlisted'), join(root, 'pkgs', 'link'), 'junction')
  await pkg('pkgs/unrelated', { name: 'other', scripts })
  await mkdir(join(root, 'pkgs', 'unnamed'))
  const plan = await modulePlan(root, ['pkgs/core/src/foo.ts'], ['node --test pkgs/core/foo.test.cjs'])
  expect(plan.warnings).toEqual([])
  expect([...plan.via]).toEqual([['pkgs/lib/shared', 'pkgs/core'], ['apps/ui', 'pkgs/lib/shared']])
  expect(plan.suggestions).toEqual(['pnpm --dir apps/ui test'])
  expect((await modulePlan(root, ['pkgs/core/foo.ts', 'apps/ui/main.ts'])).via.has('apps/ui')).toBe(false)
  expect((await modulePlan(root, ['unlisted/x.ts'])).via.size).toBe(0)
})

it('多个 Vitest 目录分批验证，只有实际报告覆盖的文件才能消除缺口', async () => {
  await file('package.json', JSON.stringify({ workspaces: { packages: ['pkgs/*'] }, scripts: { test: 'vitest run' } }))
  const paths: string[] = []
  for (let i = 0; i < 14; i++) {
    const dir = 'pkgs/' + 'x'.repeat(78) + i
    await pkg(dir, { name: 'pkg' + i })
    await file(dir + '/module.spec.ts')
    paths.push(dir + '/index.ts')
  }
  await pkg('pkgs/types', { name: 'types' })
  await pkg('pkgs/types/nested', { name: 'nested' })
  await file('pkgs/types/nested/only.test.ts')
  await file('pkgs/types/index.d.ts')
  paths.push('pkgs/types/index.d.ts')
  const plan = await modulePlan(root, paths)
  expect(plan.warnings).toEqual([])
  expect(plan.suggestions).toHaveLength(2)
  expect(plan.suggestions.every(cmd => cmd.length <= 1024 && cmd.startsWith('npm test -- '))).toBe(true)
  expect(plan.checks.size).toBe(14)
  const first = [...plan.checks.keys()][0]!
  const evidence = new Map([['npm test', new Set([first + '/module.spec.ts'])]])
  const partial = await modulePlan(root, paths, ['npm test', 'npm --prefix ' + first + ' test'], evidence)
  expect(partial.missing.size).toBe(13)
  expect(partial.missing.has(first)).toBe(false)
})

it('配置不完整或超限时提示人工复核，保留可以定位的检查', async () => {
  for (const config of ['packages: [', 'packages: [null]', 'packages: "../pkg"', 'packages: ["../pkg"]', 'x'.repeat(2097153)]) {
    await file('pnpm-workspace.yaml', config)
    const result = await modulePlan(root, ['pkgs/core/x.ts'])
    expect(result.warnings).toHaveLength(1)
    expect(result.checks.has('pkgs/core')).toBe(true)
  }
  await file('pnpm-workspace.yaml', 'packages: ["pkgs/**"]')
  await pkg('pkgs/dup', { name: '@demo/core' })
  expect((await modulePlan(root, ['pkgs/core/x.ts'])).warnings).toHaveLength(1)
  await file('pkgs/dup/package.json', 'null')
  expect((await modulePlan(root, ['pkgs/core/x.ts'])).warnings).toHaveLength(1)
  await file('pkgs/dup/package.json', '{}')
  await mkdir(join(root, 'pkgs', 'deep/'.repeat(13)), { recursive: true })
  expect((await modulePlan(root, ['pkgs/core/x.ts'])).warnings).toHaveLength(1)
  const warnings = new Set<string>()
  expect(await vitestFiles(root, 'gone', warnings)).toEqual(new Set())
  expect(warnings.size).toBe(1)
})

it('对过宽的工作区和测试目录有界扫描，不将不完整结果当成完整依赖图', async () => {
  await file('package.json', JSON.stringify({ workspaces: ['pkgs/*'] }))
  for (let i = 0; i < 256; i += 16) {
    await Promise.all(Array.from({ length: 16 }, (_, n) => pkg('pkgs/p' + (i + n), { name: 'p' + (i + n) })))
  }
  const result = await modulePlan(root, ['pkgs/core/x.ts'])
  expect(result.warnings).toHaveLength(1)
  const warnings = new Set<string>()
  await vitestFiles(root, 'pkgs', warnings)
  expect(warnings.size).toBe(1)
}, 15000)
