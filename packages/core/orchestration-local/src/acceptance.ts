import { createHash } from 'node:crypto'
import { lstat, open, realpath } from 'node:fs/promises'
import { isAbsolute, relative, resolve } from 'node:path'
import type { WorkerAcceptance, WorkerCheck, WorkerDispatchInput } from '@lcode/orchestration'
import { normalizePath } from '@lcode/util'

/** 不执行自然语言里的命令。旧的单一「文件存在」判据可无歧义转换。 */
export function checksFor(input: Pick<WorkerDispatchInput, 'checks' | 'doneWhen'>): readonly WorkerCheck[] {
  if (input.checks === undefined) {
    const match = /^([^\s]+) exists(?: on disk)?$/i.exec(input.doneWhen?.trim() ?? '')
    return match ? [{ kind: 'fileExists', path: match[1]! }] : []
  }
  const valid = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '' && v.length <= 1024
  if (!Array.isArray(input.checks) || input.checks.length > 12) throw new Error('验收条件最多 12 项')
  return input.checks.map(c => {
    if (c?.kind === 'commandSucceeded' && valid(c.command)) return { kind: c.kind, command: c.command }
    if (valid(c?.path)) {
      if (c.kind === 'fileExists' || c.kind === 'fileChanged' || c.kind === 'changesWithin') return { kind: c.kind, path: c.path }
      if (c.kind === 'fileContains' && valid(c.text)) return { kind: c.kind, path: c.path, text: c.text }
    }
    throw new Error('不支持或不完整的验收条件')
  })
}

export interface Evidence {
  readonly scopeUncertain?: boolean
  readonly changedPaths: readonly string[]
  readonly accessed: ReadonlySet<string>
  readonly commands: ReadonlyMap<string, 'passed' | 'failed' | 'unverified'>
}

const LIMIT = 2 * 1024 * 1024
export function outside(name: string) {
  return isAbsolute(name) || /[:\0]/.test(name) || name.split('/').includes('..')
}
type Snapshot = { state: 'missing' | 'unknown' | 'exists' } | { state: 'read'; data: Buffer }

/** 只接受工作区内的常规文件。拒绝链接、设备文件、盘符、父目录和 NTFS 备用数据流。 */
export async function snapshot(root: string, path: string, content: boolean): Promise<Snapshot> {
  const name = normalizePath(path)
  if (outside(name)) return { state: 'unknown' }
  try {
    let target = normalizePath(await realpath(root))
    for (const part of name.split('/')) {
      target = normalizePath(resolve(target, part))
      if ((await lstat(target)).isSymbolicLink()) return { state: 'unknown' }
    }
    const info = await lstat(target)
    if (!info.isFile()) return { state: 'missing' }
    if (!content) return { state: 'exists' }
    if (info.size > LIMIT || info.nlink !== 1) return { state: 'unknown' }
    const file = await open(target, 'r')
    try {
      const stat = await file.stat()
      if (stat.dev !== info.dev || stat.ino !== info.ino || stat.size !== info.size) return { state: 'unknown' }
      const data = Buffer.alloc(info.size + 1)
      const { bytesRead } = await file.read(data)
      return bytesRead === info.size ? { state: 'read', data: data.subarray(0, bytesRead) } : { state: 'unknown' }
    } finally {
      await file.close()
    }
  } catch (err) {
    return { state: (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unknown' }
  }
}

function digest(data: Buffer) {
  return createHash('sha256').update(data).digest('hex')
}

export async function captureBaseline(root: string | undefined, checks: readonly WorkerCheck[]) {
  const baseline = new Map<string, string>()
  if (root) for (const c of checks) {
    if (c.kind !== 'fileChanged') continue
    const before = await snapshot(root, c.path, true)
    if (before.state === 'read') baseline.set(c.path, digest(before.data))
    if (before.state === 'missing') baseline.set(c.path, 'missing')
  }
  return baseline
}

export async function verifyChecks(
  root: string | undefined, checks: readonly WorkerCheck[], baseline: ReadonlyMap<string, string>, evidence: Evidence,
): Promise<WorkerAcceptance> {
  if (!checks.length) return { status: 'unverified', reasons: ['未指定可自动验证的条件'] }
  const reasons: string[] = []
  let failed = false
  for (const [index, c] of checks.entries()) {
    const label = '第 ' + (index + 1) + ' 项'
    if (c.kind === 'commandSucceeded') {
      const result = evidence.commands.get(c.command)
      if (!result || result === 'failed') {
        failed = true
        reasons.push(label + (result ? '命令失败' : '未执行指定命令'))
      } else if (result !== 'passed') reasons.push(label + '缺少对应的前台命令退出结果')
      continue
    }
    if (!root) {
      reasons.push(label + '无法确定工作区')
      continue
    }
    const base = resolve(root, normalizePath(c.path))
    if (c.kind === 'changesWithin') {
      if (outside(normalizePath(c.path))) reasons.push(label + '验收范围超出工作区')
      else if (evidence.changedPaths.some(p => outside(normalizePath(relative(base, resolve(root, normalizePath(p))))))) {
        failed = true
        reasons.push(label + '存在范围外的文件操作')
      } else if (evidence.scopeUncertain || !evidence.changedPaths.length) reasons.push(label + '文件操作记录不足以确认范围')
      continue
    }
    const same = (p: string) => relative(resolve(root, normalizePath(p)), base) === ''
    const allowed = c.kind === 'fileChanged' ? evidence.changedPaths : [...evidence.accessed]
    if (c.kind !== 'fileExists' && !allowed.some(same)) {
      reasons.push(label + '缺少成功的文件操作记录')
      continue
    }
    const after = await snapshot(root, c.path, c.kind !== 'fileExists')
    if (after.state === 'unknown') reasons.push(label + '无法安全读取或文件过大')
    if (after.state === 'missing') {
      failed = true
      reasons.push(label + '目标文件不存在')
    }
    if (after.state !== 'read') continue
    if (c.kind === 'fileContains' && !after.data.includes(c.text)) {
      failed = true
      reasons.push(label + '文件缺少指定文本')
    }
    if (c.kind === 'fileChanged') {
      const before = baseline.get(c.path)
      if (!before) reasons.push(label + '缺少变更前的文件摘要')
      else if (before === digest(after.data)) {
        failed = true
        reasons.push(label + '文件内容没有变化')
      }
    }
  }
  return { status: failed ? 'failed' : reasons.length ? 'unverified' : 'passed', reasons }
}
