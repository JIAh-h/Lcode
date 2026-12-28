import { createHash } from 'node:crypto'
import { open, realpath, stat } from 'node:fs/promises'
import { extname, isAbsolute, relative, resolve, sep } from 'node:path'
import { normalizePath } from '@lcode/util'
import type { SessionEvent } from '@lcode/session'
import { viewerRule, type PreviewDocument, type PreviewRef } from './preview-contract.ts'

const imageTypes: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
}

function contained(root: string, path: string) {
  const rel = relative(root, path)
  return !!rel && !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)
}

/** No filesystem discovery from the preview page. Only the selected file is read. */
export async function resolvePreviewPath(ref: PreviewRef, workspace: string | undefined, selected?: string) {
  if (
    !ref.path ||
    typeof ref.path !== 'string' ||
    /[\0\r\n]/.test(ref.path) ||
    /^[\\/]{2}/.test(ref.path) ||
    (process.platform === 'win32' && /:/.test(ref.path.replace(/^[a-z]:[\\/]/i, '')))
  )
    throw Error('无效的文件路径')
  if (ref.grant) {
    if (!selected || ref.path !== selected || normalizePath(await realpath(selected)) !== selected)
      throw Error('请重新选择文件')
    return selected
  }
  if (!workspace) throw Error('请使用 + 选择文件')
  const base = resolve(workspace)
  const path = resolve(base, ref.path)
  if (!contained(base, path)) throw Error('工作区外的文件请使用 + 选择')
  const target = await realpath(path)
  if (!contained(await realpath(base), target)) throw Error('文件实际位置超出工作区')
  return normalizePath(target)
}

/** A plugin diff or a link in assistant text cannot authorize automatic execution. */
export function verifiedWrite(events: readonly SessionEvent[], ref: PreviewRef, root: string) {
  if (!Number.isSafeInteger(ref.seq)) return false
  const i = events.findLastIndex((e) => e.seq === ref.seq)
  const e = events[i]
  if (e?.type !== 'tool/result' || e.data.message.isError || e.data.error) return false
  const m = e.data.meta as { path?: string; card?: string; changes?: { path: string; kind: string }[] } | undefined
  if (
    m?.card !== 'diff' ||
    !Array.isArray(m.changes) ||
    !m.changes.some(
      (c) => typeof c?.path === 'string' && normalizePath(c.path) === ref.path && ['create', 'modify'].includes(c.kind),
    )
  )
    return false
  for (let n = i - 1; n >= 0; n--) {
    const call = events[n]!
    if (call.type === 'turn/start') break
    if (call.type !== 'tool/call' || call.data.callId !== e.data.message.toolCallId) continue
    if (call.data.turn !== e.data.turn || call.data.step !== e.data.step || !['write', 'edit'].includes(call.data.name))
      return false
    try {
      const args = JSON.parse(call.data.arguments)
      return typeof args.path === 'string' && relative(resolve(root, args.path), resolve(root, ref.path)) === ''
    } catch {
      return false
    }
  }
  return false
}

export async function readPreview(path: string, canRun: boolean): Promise<PreviewDocument> {
  const ext = extname(path).toLowerCase()
  const { viewer, maxBytes: limit } = viewerRule(path)
  const before = await stat(path)
  if (!before.isFile()) throw Error('只能预览普通文件')
  if (before.size > limit && viewer !== 'text') throw Error('文件过大，无法安全预览')
  const fd = await open(path, 'r')
  try {
    const info = await fd.stat()
    if (
      !info.isFile() ||
      before.dev !== info.dev ||
      before.ino !== info.ino ||
      before.size !== info.size ||
      normalizePath(await realpath(path)) !== path
    )
      throw Error('文件已变化，请刷新')
    const buf = Buffer.alloc(Math.min(info.size, limit))
    let offset = 0
    while (offset < buf.length) {
      const { bytesRead } = await fd.read(buf, offset, buf.length - offset, offset)
      if (!bytesRead) throw Error('文件已变化，请刷新')
      offset += bytesRead
    }
    const after = await fd.stat()
    if (after.size !== info.size || after.mtimeMs !== info.mtimeMs) throw Error('文件已变化，请刷新')
    if (viewer !== 'image' && buf.includes(0)) throw Error('暂不支持此二进制文件')
    const content =
      viewer === 'image' ? 'data:' + imageTypes[ext] + ';base64,' + buf.toString('base64') : buf.toString('utf8')
    return {
      path,
      size: info.size,
      truncated: info.size > limit,
      viewer,
      content,
      canRun,
      version: createHash('sha256').update(buf).digest('hex'),
    }
  } finally {
    await fd.close()
  }
}
