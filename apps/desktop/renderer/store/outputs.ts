import type { SessionEvent } from '@lcode/session'
import { normalizePath } from '@lcode/util'
import type { EditedFile, EditedFileHunk } from '../components/EditedFilesCard.tsx'
import { viewerFor } from '../../electron/preview-contract.ts'

export function fileKey(path: string, root?: string | null) {
  let name = normalizePath(path).replace(/^\.\//, '')
  if (root && !/^(?:[a-z]:|\/)/i.test(name)) name = normalizePath(root.replace(/[\\/]$/, '') + '/' + name)
  return /^[a-z]:\//i.test(name) ? name.toLowerCase() : name
}

export const shortPath = (path: string) => normalizePath(path).split('/').slice(-2).join('/')

export interface OutputChange {
  path: string
  kind: string
  additions: number
  deletions: number
  hunks: EditedFileHunk[]
  seq: number
}
function object(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null
}

export function changesOf(event: SessionEvent): OutputChange[] {
  if (event.type !== 'tool/result' || event.data.error || event.data.message.isError) return []
  const m = event.data.meta
  if (!object(m) || m['card'] !== 'diff') return []
  const hunks = Array.isArray(m['hunks'])
    ? m['hunks'].flatMap((h) => {
        if (!object(h)) return []
        const oldLines = Array.isArray(h['oldLines']) ? h['oldLines'].map(String) : []
        const newLines = Array.isArray(h['newLines']) ? h['newLines'].map(String) : []
        return oldLines.length || newLines.length ? [{ oldLines, newLines }] : []
      })
    : []
  const changes: unknown = m['shadowed'] === true ? [{ path: m['path'], kind: 'shadowed' }] : m['changes']
  if (!Array.isArray(changes)) return []
  return changes.flatMap((c) =>
    !object(c) || typeof c['path'] !== 'string' || !c['path'] || typeof c['kind'] !== 'string'
      ? []
      : [
          {
            path: normalizePath(c['path']),
            kind: c['kind'],
            seq: event.seq,
            hunks,
            additions: Number(c['additions']) || 0,
            deletions: Number(c['deletions']) || 0,
          },
        ],
  )
}

/** Group by visible user boundaries in a single pass. The timeline omits tool results. */
export function outputsByMessage(events: readonly SessionEvent[], sessionId: string, userSeqs: ReadonlySet<number>) {
  const groups = new Map<number, Map<string, EditedFile>>()
  let key = 0
  for (const event of events) {
    if (userSeqs.has(event.seq)) key = event.seq
    if (event.type !== 'tool/result') continue
    for (const c of changesOf(event)) {
      let files = groups.get(key)
      if (!files) groups.set(key, (files = new Map()))
      const id = fileKey(c.path)
      const prev = files.get(id)
      if (c.kind === 'shadowed' || (c.kind === 'delete' && prev?.kind === 'create')) {
        files.delete(id)
        continue
      }
      const kind =
        c.kind === 'delete'
          ? 'delete'
          : prev?.kind === 'delete'
            ? 'modify'
            : prev?.kind === 'create'
              ? 'create'
              : c.kind
      const hunks = [...(prev?.hunks ?? []), ...c.hunks]
      files.set(id, {
        sessionId,
        path: c.path,
        kind,
        seq: c.seq,
        additions: (prev?.additions ?? 0) + c.additions,
        deletions: (prev?.deletions ?? 0) + c.deletions,
        ...(hunks.length ? { hunks } : {}),
      })
    }
  }
  return groups
}

export function wantsPreview(prompt: string, file: string) {
  const kind = viewerFor(file)
  if (
    kind === 'text' ||
    /(?:不要|不用|别|无需|禁止).{0,6}(?:打开|预览|运行)|\b(?:do not|don't|no) (?:open|preview|run)\b/i.test(prompt)
  )
    return false
  if (/预览|展示效果|显示效果|\bpreview\b/i.test(prompt)) return true
  if (kind === 'markdown') return false
  return (
    /(?:生成|绘制|创建|制作|画|做|设计|写|输出|导出|搭建|create|generate|build|draw|make|design|write)/i.test(prompt) &&
    /(?:\bhtml?\b|svg|gif|png|jpe?g|webp|图[片像标表形]|插画|海报|动画|动图|网页|页面|网站|可视化|原型|游戏|animation|web\s*page|website|image|chart|diagram|game|logo|canvas)/i.test(
      prompt,
    )
  )
}
