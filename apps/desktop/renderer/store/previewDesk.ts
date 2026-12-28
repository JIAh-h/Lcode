import { createContext, useEffect, useRef, useState } from 'react'
import type { SessionEvent } from '@lcode/session'
import { viewerFor, type PreviewDocument, type PreviewRef } from '../../electron/preview-contract.ts'
import { changesOf, fileKey, wantsPreview } from './outputs.ts'
import { t } from '../i18n/index.ts'
import { toast } from '../components/toast.ts'

export type OpenFile = (path: string) => void
export const OpenFileContext = createContext<OpenFile | null>(null)
export const previewModes = ['智能预览', '仅手动打开', '关闭产物预览'] as const
export function previewMode() {
  try {
    return previewModes.find((x) => x === localStorage.getItem('lcode.preview.mode')) ?? previewModes[0]
  } catch {
    return previewModes[0]
  }
}
export function previewBlocked() {
  return !!document.querySelector(
    'dialog[open], [role="dialog"], [role="alertdialog"], .overlay, .modal-mask, [role="menu"], body.resizing, .edhover-pop',
  )
}

export type PreviewTab = {
  key: string
  file: PreviewRef
  doc?: PreviewDocument | undefined
  source?: boolean
  error?: string
  loading?: boolean
  dirty?: boolean
  stale?: boolean
  userSeq?: number
  scale?: number | 'original'
}
type Desk = { tabs: PreviewTab[]; selected: string; inline: PreviewTab | null }
const empty = (): Desk => ({ tabs: [], selected: '', inline: null })

export function closeTab(state: Desk, key: string): Desk {
  const idx = state.tabs.findIndex((x) => x.key === key)
  const tabs = state.tabs.filter((x) => x.key !== key)
  return {
    ...state,
    tabs,
    selected: state.selected === key ? ((tabs[idx] ?? tabs[idx - 1])?.key ?? '') : state.selected,
  }
}

export function addTab(state: Desk, tab: PreviewTab): Desk {
  return {
    ...state,
    selected: tab.key,
    inline: state.inline?.key === tab.key ? null : state.inline,
    tabs: state.tabs.some((x) => x.key === tab.key) ? state.tabs : [...state.tabs, tab],
  }
}

export function usePreviewDesk(
  sessionId: string,
  root: string | null,
  epoch: number,
  show: () => void,
  hide: () => void,
  followup: (path: string) => void,
) {
  const [value, setValue] = useState<Desk>(empty)
  const state = useRef(value)
  const generations = useRef(new Map<string, symbol>())
  const pending = useRef(new Map<string, ReturnType<typeof setTimeout>>())
  const suppressed = useRef(new Set<number>())
  const candidate = useRef<{ seq: number; key: string } | null>(null)
  const positions = useRef(new Map<string, { left: number; top: number }>())
  const lifecycle = useRef(0)
  const api = window.lcode?.preview
  const commit = (next: Desk) => {
    state.current = next
    setValue(next)
  }
  const get = (key: string) =>
    state.current.tabs.find((x) => x.key === key) ??
    (state.current.inline?.key === key ? state.current.inline : undefined)
  const patch = (key: string, change: Partial<PreviewTab>) => {
    const prev = state.current
    if (prev.inline?.key === key) commit({ ...prev, inline: { ...prev.inline, ...change } })
    else if (prev.tabs.some((x) => x.key === key))
      commit({ ...prev, tabs: prev.tabs.map((x) => (x.key === key ? { ...x, ...change } : x)) })
  }
  useEffect(() => {
    commit(empty())
    return () => {
      lifecycle.current++
      for (const tab of state.current.tabs) if (tab.file.grant) void api?.release(tab.file.grant)
      for (const timer of pending.current.values()) clearTimeout(timer)
      pending.current.clear()
      generations.current.clear()
      suppressed.current.clear()
      candidate.current = null
      positions.current.clear()
    }
  }, [sessionId, epoch, api])

  const read = async (tab: PreviewTab, automatic = false) => {
    const { key, file } = tab
    if (!api) return
    const token = Symbol()
    generations.current.set(key, token)
    if (!automatic) patch(key, { loading: true })
    try {
      const doc = await api.read(file)
      if (generations.current.get(key) !== token) return
      if (
        automatic &&
        (!doc.canRun ||
          previewBlocked() ||
          document.hidden ||
          previewMode() !== previewModes[0] ||
          suppressed.current.has(tab.userSeq!) ||
          candidate.current?.seq !== tab.userSeq ||
          get(key))
      )
        return
      // Avoid restarting a live animation on an identical tool write. A manual
      // refresh (no sequence) always remounts, including after a failed load.
      if (!automatic && file.seq !== undefined && get(key)?.doc?.version === doc.version && !get(key)?.error) {
        patch(key, { loading: false, stale: false })
        return
      }
      const update = { file, doc, error: '', loading: false, stale: false, dirty: false }
      if (automatic) commit({ ...state.current, inline: { ...tab, ...update } })
      else patch(key, tab.userSeq !== undefined ? { ...update, userSeq: tab.userSeq } : update)
    } catch (error) {
      if (generations.current.get(key) !== token || automatic) return
      const reason =
        error instanceof Error ? error.message.replace(/^Error invoking remote method .*?: Error: /, '') : ''
      patch(key, { loading: false, error: reason.includes('ENOENT') ? t('找不到该文件') : t(reason || '读取文件失败') })
    }
  }
  function openFile(file: PreviewRef) {
    const key = fileKey(file.path, root)
    const found = get(key)
    if (found && file.grant && found.file.grant !== file.grant) {
      if (found.doc?.canRun && !found.error) {
        void api.release(file.grant)
        commit(addTab(state.current, found))
        show()
        return
      }
      if (found.file.grant) void api?.release(found.file.grant)
      patch(key, { file })
    }
    const next = get(key) ?? { key, file }
    commit(addTab(state.current, next))
    show()
    if (!found || found.error || file.grant) void read(next)
  }
  function open(path: string) {
    openFile({ sessionId, path })
  }
  async function pick() {
    const at = lifecycle.current
    try {
      const files = await api.pick(sessionId)
      for (const file of files) {
        if (lifecycle.current === at) openFile(file)
        else if (file.grant) void api.release(file.grant)
      }
    } catch {
      toast(t('读取文件失败'))
    }
  }
  function close(tab: PreviewTab) {
    generations.current.delete(tab.key)
    clearTimeout(pending.current.get(tab.key))
    pending.current.delete(tab.key)
    positions.current.delete('source:' + tab.key)
    positions.current.delete('view:' + tab.key)
    if (tab.file.grant) void api?.release(tab.file.grant)
    if (tab.userSeq !== undefined) suppressed.current.add(tab.userSeq)
    if (state.current.inline?.key === tab.key) {
      commit({ ...state.current, inline: null })
      return
    }
    const next = closeTab(state.current, tab.key)
    commit(next)
    if (!next.tabs.length) hide()
  }
  /** Called only for newly delivered, foreground tool results. Never replay a snapshot. */
  function onWrite(event: SessionEvent, userSeq: number, prompt: string) {
    if (!api || event.type !== 'tool/result') return
    for (const c of changesOf(event)) {
      const key = fileKey(c.path, root)
      clearTimeout(pending.current.get(key))
      pending.current.delete(key)
      generations.current.delete(key)
      if (c.kind === 'delete' || c.kind === 'shadowed') {
        if (state.current.inline?.key === key) commit({ ...state.current, inline: null })
        else if (get(key)) patch(key, { error: t('文件已删除'), doc: undefined, loading: false })
        continue
      }
      if (c.kind !== 'create' && c.kind !== 'modify') continue
      if (!get(key)) {
        if (
          previewMode() !== previewModes[0] ||
          suppressed.current.has(userSeq) ||
          !wantsPreview(prompt, c.path) ||
          viewerFor(c.path) === 'text' ||
          document.hidden ||
          previewBlocked()
        )
          continue
        // Multiple visual outputs in a turn have no unambiguous primary file.
        if (candidate.current?.seq === userSeq && candidate.current.key !== key) {
          suppressed.current.add(userSeq)
          if (state.current.inline?.userSeq === userSeq) commit({ ...state.current, inline: null })
          continue
        }
        if (c.kind !== 'create' && candidate.current?.seq !== userSeq && !/预览|preview/i.test(prompt)) continue
        candidate.current = { seq: userSeq, key }
      }
      const file = { sessionId, path: c.path, seq: c.seq }
      pending.current.set(
        key,
        setTimeout(() => {
          pending.current.delete(key)
          const tab = get(key)
          if (!tab) {
            if (state.current.inline?.userSeq === userSeq && state.current.inline.key !== key) return
            if (
              wantsPreview(prompt, file.path) &&
              previewMode() === previewModes[0] &&
              !suppressed.current.has(userSeq)
            )
              void read({ file, key, userSeq }, true)
          } else if (tab.dirty || tab.file.grant) patch(key, { stale: true })
          else {
            void read({ ...tab, file, userSeq })
          }
        }, 300),
      )
    }
  }
  const selected = value.tabs.find((tab) => tab.key === value.selected && tab.file.sessionId === sessionId)
  return {
    ...value,
    selected,
    open,
    pick,
    close,
    patch,
    onWrite,
    followup,
    positions: positions.current,
    select: (key: string) => commit({ ...state.current, selected: key }),
    refresh: (tab: PreviewTab) =>
      read({ ...tab, file: tab.file.grant ? { ...tab.file } : { sessionId, path: tab.file.path } }),
  }
}
export type PreviewDesk = ReturnType<typeof usePreviewDesk>
