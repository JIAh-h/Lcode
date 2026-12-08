/**
 * 同步所有包的版本号。
 *
 * 用法：
 *   node scripts/set-version.mjs 0.1.1
 *   node scripts/set-version.mjs 0.1.1 --dry
 *
 * 跳过：node_modules / out / dist / templates / .git / coverage / native
 */

import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'

const target = process.argv[2]
const dryRun = process.argv.includes('--dry')

if (target === undefined || !/^\d+\.\d+\.\d+(-[\w.]+)?$/.test(target)) {
  console.error('usage: node scripts/set-version.mjs <x.y.z> [--dry]')
  process.exit(1)
}

const repoRoot = process.cwd()
const SKIP_DIRS = new Set(['node_modules', 'out', 'dist', 'templates', '.git', 'coverage', 'native'])

function collectPackageJsons(dir, acc) {
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return acc
  }
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue
      collectPackageJsons(join(dir, entry.name), acc)
    } else if (entry.name === 'package.json') {
      acc.push(join(dir, entry.name))
    }
  }
  return acc
}

const files = collectPackageJsons(repoRoot, [])
const VERSION_RE = /("version"\s*:\s*")([^"]*)(")/

let changed = 0
for (const abs of files) {
  const text = readFileSync(abs, 'utf8')
  let touched = false
  const next = text.replace(VERSION_RE, function (match, pre, oldVersion, post) {
    if (oldVersion === target) return match
    touched = true
    changed += 1
    if (!dryRun) {
      console.log('  ' + relative(repoRoot, abs) + '  ' + oldVersion + ' -> ' + target)
    }
    return pre + target + post
  })
  if (!dryRun && touched) writeFileSync(abs, next, 'utf8')
}

if (dryRun) {
  console.log('dry run: would update ' + changed + ' package.json files')
} else {
  console.log('updated ' + changed + ' package.json files to ' + target)
}
