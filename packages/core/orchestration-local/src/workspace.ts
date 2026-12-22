/// <reference path="./js-yaml.d.ts" />
import { readdir } from 'node:fs/promises'
import { join, relative, resolve } from 'node:path'
import { load } from 'js-yaml'
import { normalizePath } from '@lcode/util'
import { outside, snapshot } from './acceptance.ts'

interface Manifest {
  name?: string
  packageManager?: string
  scripts?: { test?: string }
  dependencies?: Record<string, string>
  devDependencies?: Record<string, string>
  optionalDependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
}

const part = /^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/
const skip = new Set(['node_modules', 'dist', 'coverage', 'out', 'target'])
const incomplete = '工作区声明、包清单或目录范围无法完整解析，请手动核对下游测试'

export function isTestFile(path: string) {
  return /(?:^|[./])(?:test|spec)\.[cm]?[jt]sx?$/i.test(path)
}

/** 避免对只有类型或实现文件的共享包推荐空的 Vitest 过滤器。 */
export async function vitestFiles(root: string, dir: string, warnings: Set<string>) {
  const queue = [dir]
  const files = new Set<string>()
  try {
    for (const current of queue) {
      const entries = await readdir(normalizePath(join(root, current)), { withFileTypes: true })
      if (current !== dir && entries.some(entry => entry.name === 'package.json')) continue
      for (const entry of entries) {
        if (entry.isFile() && isTestFile(entry.name)) files.add(normalizePath(join(current, entry.name)))
        if (entry.isDirectory() && part.test(entry.name) && !skip.has(entry.name)) {
          if (queue.length >= 128) throw new Error(incomplete)
          queue.push(normalizePath(join(current, entry.name)))
        }
      }
    }
  } catch { warnings.add(incomplete) }
  return files
}

async function readPackage(root: string, dir: string) {
  const data = await snapshot(root, normalizePath(join(dir, 'package.json')), true)
  if (data.state === 'missing') return undefined
  if (data.state !== 'read') throw new Error(incomplete)
  const pkg = JSON.parse(data.data.toString('utf8'))
  if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) throw new Error(incomplete)
  return pkg as Manifest
}

/** 定位最近的清单。测试文件与改动文件分别计算，不能用上游的测试抵消下游缺口。 */
export async function owners(root: string, files: readonly string[], warnings: Set<string>) {
  const result = new Map<string, Manifest>()
  const visited = new Set<string>()
  for (const file of files) {
    const name = normalizePath(relative(root, resolve(root, normalizePath(file))))
    if (outside(name)) continue
    const parts = name.split('/').slice(0, -1)
    if (parts.length > 12 || parts.some(p => !part.test(p) || p === 'node_modules')) continue
    while (parts.length) {
      const dir = parts.join('/')
      if (visited.has(dir)) break
      visited.add(dir)
      try {
        const pkg = await readPackage(root, dir)
        if (!pkg) { parts.pop(); continue }
        result.set(dir, pkg)
      } catch { warnings.add(incomplete) }
      break
    }
  }
  return result
}

// 工作区配置只用于匹配枚举出的相对目录。绝不把配置中的字符串当路径打开。
async function workspacePatterns(root: string) {
  const yaml = await snapshot(root, 'pnpm-workspace.yaml', true)
  let patterns: unknown
  if (yaml.state === 'missing') {
    const pkg = await readPackage(root, '')
    const spec = (pkg as { workspaces?: string[] | { packages: string[] } } | undefined)?.workspaces
    patterns = Array.isArray(spec) ? spec : spec?.packages
  } else {
    if (yaml.state !== 'read') throw new Error(incomplete)
    patterns = (load(yaml.data.toString('utf8')) as { packages?: unknown })?.packages
  }
  if (patterns === undefined) return []
  if (!Array.isArray(patterns) || patterns.length > 64) throw new Error(incomplete)
  return patterns.map(pattern => {
    if (typeof pattern !== 'string') throw new Error(incomplete)
    const path = pattern.replace(/^!/, '').replace(/^\.\//, '').replace(/\/$/, '').split('/')
    const deep = path.at(-1) === '**'
    if (deep) path.pop()
    if (path.some(p => p !== '*' && !part.test(p))) throw new Error(incomplete)
    return { path, deep, exclude: pattern.startsWith('!') }
  })
}

async function scan(root: string, patterns: Awaited<ReturnType<typeof workspacePatterns>>) {
  const packages = new Map<string, Manifest>()
  const dirs = ['']
  for (const dir of dirs) {
    const entries = await readdir(normalizePath(join(root, dir)), { withFileTypes: true })
    for (const entry of entries) {
      if (!entry.isDirectory() || !part.test(entry.name) || skip.has(entry.name)) continue
      const child = normalizePath(join(dir, entry.name))
      const parts = child.split('/')
      const matches = patterns.filter(({ path }) => path.every((p, i) => i >= parts.length || p === '*' || p === parts[i]))
      const applies = matches.filter(p => p.deep ? parts.length >= p.path.length : parts.length === p.path.length)
      if (applies.some(p => p.exclude && p.deep)) continue
      if (matches.some(p => !p.exclude && (p.deep || p.path.length > parts.length))) {
        if (dirs.length >= 1024 || parts.length > 12) throw new Error(incomplete)
        dirs.push(child)
      }
      if (!applies.length || applies.some(p => p.exclude)) continue
      const pkg = await readPackage(root, child)
      if (pkg?.name) {
        if (packages.size >= 256) throw new Error(incomplete)
        packages.set(child, pkg)
      }
    }
  }
  return packages
}

/** 从所有改动包同时反向遍历，记录最短的一条影响路径。无测试的中间包也参与传播。 */
export async function affectedPackages(root: string, paths: readonly string[], warnings: Set<string>) {
  const affected = await owners(root, paths, warnings)
  const via = new Map<string, string>()
  if (affected.size) {
    try {
      const patterns = await workspacePatterns(root)
      if (patterns.length) {
        const all = await scan(root, patterns)
        const names = new Set<string>()
        const users = new Map<string, Set<string>>()
        for (const [dir, pkg] of all) {
          const name = pkg.name!
          if (names.has(name)) throw new Error(incomplete)
          names.add(name)
          for (const field of [pkg.dependencies, pkg.devDependencies, pkg.optionalDependencies, pkg.peerDependencies]) {
            if (!field) continue
            for (const dep of Object.keys(field)) {
              const dirs = users.get(dep) ?? new Set<string>()
              dirs.add(dir)
              users.set(dep, dirs)
            }
          }
        }
        for (const dir of affected.keys()) {
          const name = all.get(dir)?.name
          if (!name) continue
          for (const user of users.get(name) ?? []) {
            if (affected.has(user)) continue
            via.set(user, dir)
            affected.set(user, all.get(user)!)
          }
        }
      }
    } catch { warnings.add(incomplete) }
  }
  return { affected, via }
}
