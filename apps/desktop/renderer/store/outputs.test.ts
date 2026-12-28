import { describe, expect, it } from 'vitest'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { normalizePath } from '@lcode/util'
import type { SessionEvent } from '@lcode/session'
import { viewerFor } from '../../electron/preview-contract.ts'
import { readPreview, resolvePreviewPath, verifiedWrite } from '../../electron/preview-files.ts'
import { changesOf, fileKey, outputsByMessage, wantsPreview } from './outputs.ts'
import { addTab, closeTab } from './previewDesk.ts'

const path = 'out/pelican-bicycle.html'
const file = { sessionId: 's', path }
const result = (seq: number, kind: string, name = path, error = false) =>
  ({
    type: 'tool/result',
    seq,
    data: {
      turn: 1,
      step: 1,
      message: { isError: error, toolCallId: 'c' },
      meta: {
        card: 'diff',
        path: name,
        shadowed: kind === 'shadowed',
        changes: kind === 'shadowed' ? [] : [{ kind, path: name, additions: 2, deletions: 1 }],
      },
    },
  }) as unknown as SessionEvent
const user = (seq: number) => ({ type: 'user/message', seq }) as SessionEvent

describe('output projection', () => {
  it('merges updates in one visible turn and drops the removed temporary verifier even with empty changes', () => {
    const events = [
      user(2),
      result(3, 'create'),
      result(4, 'create', 'out/_verify-pelican.mjs'),
      result(5, 'modify', 'out\\pelican-bicycle.html'),
      result(6, 'shadowed', 'out/_verify-pelican.mjs'),
      user(7),
      result(8, 'modify'),
      result(9, 'delete', 'old.txt'),
    ]
    const groups = outputsByMessage(events, 's', new Set([2, 7]))
    expect(groups.get(2)?.size).toBe(1)
    expect(groups.get(2)?.get(path)).toMatchObject({ seq: 5, kind: 'create', additions: 4, deletions: 2 })
    expect(groups.get(7)?.get(path)).toMatchObject({ seq: 8, kind: 'modify', additions: 2 })
    expect(groups.get(7)?.get('old.txt')?.kind).toBe('delete')
  })
  it('excludes failed results and handles replacement and net zero changes', () => {
    expect(changesOf(result(1, 'create', path, true))).toEqual([])
    const events = [
      user(2),
      result(3, 'delete'),
      result(4, 'create'),
      result(5, 'create', 't'),
      result(6, 'delete', 't'),
    ]
    const files = outputsByMessage(events, 's', new Set([2])).get(2)
    expect(files?.size).toBe(1)
    expect(files?.get(path)?.kind).toBe('modify')
  })
  it('does not treat a diff from a plugin, mismatched call, or failed write as an automatic preview', () => {
    const ref = { ...file, seq: 3 }
    const call = (name: string, target = path) =>
      ({
        type: 'tool/call',
        seq: 2,
        data: {
          name,
          arguments: JSON.stringify({ path: target }),
          turn: 1,
          step: 1,
          callId: 'c',
        },
      }) as unknown as SessionEvent
    const written = result(3, 'create')
    expect(verifiedWrite([call('write'), written], ref, '.')).toBe(true)
    expect(verifiedWrite([call('plugin_call'), written], ref, '.')).toBe(false)
    expect(verifiedWrite([call('write', 'elsewhere'), written], ref, '.')).toBe(false)
    expect(verifiedWrite([call('edit'), result(3, 'modify', path, true)], ref, '.')).toBe(false)
    expect(verifiedWrite([written], ref, '.')).toBe(false)
  })
  it('limits automatic previews to clear visual intent', () => {
    expect(wantsPreview('生成一个 HTML，里面用 SVG 绘制鹈鹕骑自行车的 2D 动画', path)).toBe(true)
    expect(wantsPreview('生成网页，不要预览', path)).toBe(false)
    expect(wantsPreview('修复测试配置', path)).toBe(false)
    expect(wantsPreview('预览', 'run.js')).toBe(false)
    expect(wantsPreview('预览', 'README.md')).toBe(true)
    expect(viewerFor('demo.SVG')).toBe('svg')
    expect(viewerFor('a.jpg.exe')).toBe('text')
    expect(viewerFor('html')).toBe('text')
  })
  it('deduplicates absolute Windows and relative paths without folding POSIX names', () => {
    expect(fileKey('./out/pelican-bicycle.html', 'D:\\Demo')).toBe(fileKey('d:/demo/out/PELICAN-bicycle.html'))
    expect(fileKey(path, '/')).toBe('/' + path)
    expect(fileKey('/x/A')).not.toBe(fileKey('/x/a'))
  })
  it('moves the inline result to a tab, selects an existing tab and closes to a neighbor', () => {
    const first = { file, key: path }
    const other = { file: { ...file, path: 'README.md' }, key: 'readme' }
    const a = addTab({ inline: first, selected: '', tabs: [] }, first)
    const b = addTab(addTab(a, other), first)
    expect(b.inline).toBeNull()
    expect(b.tabs).toHaveLength(2)
    expect(b.selected).toBe(path)
    expect(closeTab(b, 'readme').selected).toBe(path)
    const c = closeTab(b, path)
    expect(c.selected).toBe('readme')
    expect(closeTab(c, 'readme').selected).toBe('')
  })
})

describe('desktop file reader', () => {
  it('rejects outside paths, including links, and binds explicit grants to a single real file', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lcode-read-'))
    try {
      const root = join(dir, 'workspace')
      const other = join(dir, 'outside')
      await mkdir(root)
      await mkdir(other)
      await writeFile(join(other, 'a.html'), '<h1>test</h1>')
      const outside = normalizePath(await realpath(join(other, 'a.html')))
      await symlink(other, join(root, 'linked'), process.platform === 'win32' ? 'junction' : 'dir')
      await expect(resolvePreviewPath({ ...file, path: '../outside/a.html' }, root)).rejects.toThrow()
      await expect(resolvePreviewPath({ ...file, path: 'linked/a.html' }, root)).rejects.toThrow()
      await expect(resolvePreviewPath(file, undefined)).rejects.toThrow()
      await expect(resolvePreviewPath({ ...file, grant: 'g' }, root, outside)).rejects.toThrow()
      expect(await resolvePreviewPath({ ...file, path: outside, grant: 'g' }, undefined, outside)).toBe(outside)
      const doc = await readPreview(outside, false)
      expect(doc.canRun).toBe(false)
      await writeFile(outside, '<h1>changed</h1>')
      expect((await readPreview(outside, true)).version).not.toBe(doc.version)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
  it('truncates text, rejects binary and oversized HTML before rendering', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lcode-size-'))
    try {
      const put = async (name: string, data: string) => {
        await writeFile(join(dir, name), data)
        return resolvePreviewPath({ ...file, path: name }, dir)
      }
      const doc = await readPreview(await put('large.txt', 'x'.repeat(270000)), true)
      expect(doc.truncated).toBe(true)
      expect(doc.content.length).toBe(256 * 1024)
      await expect(readPreview(await put('test.bin', '\0'), true)).rejects.toThrow()
      await expect(readPreview(await put('large.html', 'x'.repeat(2 * 1024 * 1024 + 1)), true)).rejects.toThrow()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
