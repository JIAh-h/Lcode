import type { ContentBlock, SessionEvent } from '@lcode/session'
import { uiProofsOf, type UiProof } from '@lcode/session'
import { t } from '../i18n/index.ts'

export const lanes = ['input', 'model', 'tool'] as const
export type Lane = (typeof lanes)[number]
export type Filter = Lane | 'all' | 'issues'
export type Scale = 'turn' | 'time'

interface Entry {
  seq: number
  start: number
  end?: number
  text: string
  failed: boolean
}

export interface ModelRow extends Entry {
  kind: 'model'
  step: number
  request?: SessionEvent<'request/header'>
  answer?: SessionEvent<'assistant/message'>
  sources: readonly string[]
  retries: SessionEvent<'request/retry'>[]
}

export interface ToolRow extends Entry {
  kind: 'tool'
  call: SessionEvent<'tool/call'>
  result?: SessionEvent<'tool/result'>
  model?: ModelRow
  approvals: SessionEvent<'approval/asked' | 'approval/decided'>[]
  output: string
}

export type TraceRow = ModelRow | ToolRow | (Entry & { kind: 'input' })
export interface TraceTurn {
  seq: number
  turn: number
  steps: number
  rewound?: boolean
  start: number
  end?: SessionEvent<'turn/end'>
  rows: TraceRow[]
}

export function contentText(content: string | readonly ContentBlock[]): string {
  if (typeof content === 'string') return content
  return content.map(block => {
    switch (block.type) {
      case 'text': return block.text
      case 'image': return '[' + block.mediaType + ']'
      case 'image-ref': return '[' + (block.name || block.mediaType) + ']'
      case 'file-ref':
      case 'skill': return '[' + block.name + ']'
      case 'tool_use': return block.name
      case 'tool_result': return contentText(block.content)
    }
  }).join('\n')
}

export function compact(text: string) {
  return text.slice(0, 320).replace(/\s+/g, ' ').trim()
}

function argumentPreview(raw: string) {
  try {
    const obj = JSON.parse(raw) as Record<string, unknown> | null
    for (const key of ['command', 'file_path', 'path', 'query', 'pattern', 'description', 'url', 'target']) {
      const value = obj?.[key]
      if (typeof value === 'string' && value.trim()) return value
    }
  } catch { /* Preserve malformed arguments for inspection. */ }
  return raw.trim() === '{}' ? '' : raw
}

// A step ends before its tools execute. Scope call IDs to the step attempt,
// not the entire conversation, including when the same step number is retried.
export function projectTrace(events: readonly SessionEvent[]): TraceTurn[] {
  const turns: TraceTurn[] = []
  let turn: TraceTurn | undefined
  let model: ModelRow | undefined
  const calls = new Map<string, ToolRow>()
  const byInput = new Map<number, TraceTurn>()
  const prelude: SessionEvent<'user/message'>[] = []
  for (const event of events) {
    if (event.type === 'session/rewound') {
      const previous = byInput.get(event.data.toSeq)
      if (previous) previous.rewound = true
      continue
    }
    if (event.type === 'turn/start') {
      turn = { seq: event.seq, turn: event.data.turn, start: event.time, rows: [], steps: 0 }
      turns.push(turn)
      for (const input of prelude) {
        byInput.set(input.seq, turn)
        turn.rows.push({ kind: 'input', seq: input.seq, start: input.time, text: contentText(input.data.content), failed: false })
      }
      prelude.length = 0
      model = undefined
      calls.clear()
      continue
    }
    if (!turn) {
      if (!turns.length && event.type === 'user/message' && (!event.surfaceOp || event.surfaceOp === 'append')) prelude.push(event)
      continue
    }
    const entry = { seq: event.seq, start: event.time, text: '', failed: false }
    switch (event.type) {
      case 'user/message':
        if (event.surfaceOp === undefined || event.surfaceOp === 'append') {
          byInput.set(event.seq, turn)
          turn.rows.push({ ...entry, kind: 'input', text: contentText(event.data.content) })
        }
        break
      case 'step/start':
        calls.clear()
        turn.steps = Math.max(turn.steps, event.data.step)
        model = { ...entry, kind: 'model', step: event.data.step, sources: [], retries: [] }
        turn.rows.push(model)
        break
      case 'request/context':
        if (model) model.sources = event.data.sources
        break
      case 'request/header':
        if (model) {
          model.request = event
          model.start = event.time
        }
        break
      case 'request/retry':
        model?.retries.push(event)
        break
      case 'assistant/message':
        if (model) {
          model.answer = event
          model.end = event.time
          model.failed = !!event.data.interrupted
          const content = event.data.message.content
          const prose = contentText(content.filter(block => block.type !== 'tool_use')).trim()
          const tools = content.filter(block => block.type === 'tool_use').map(block => block.name)
          model.text = prose || (tools.length ? t('调用 {names}', { names: tools.join(' · ') }) : '')
        }
        break
      case 'step/end':
        if (model) model.end ??= event.time
        break
      case 'tool/call': {
        const tool: ToolRow = {
          ...entry, kind: 'tool', call: event, text: argumentPreview(event.data.arguments),
          ...(model?.step === event.data.step ? { model } : {}), output: '', approvals: [],
        }
        calls.set(event.data.callId, tool)
        turn.rows.push(tool)
        break
      }
      case 'approval/asked':
      case 'approval/decided':
        calls.get(event.data.callId)?.approvals.push(event)
        break
      case 'tool/result': {
        const tool = calls.get(event.data.message.toolCallId)
        if (tool && !tool.result && tool.call.data.turn === event.data.turn && tool.call.data.step === event.data.step) {
          tool.result = event
          tool.end = event.time
          tool.output = contentText(event.data.message.content)
          tool.failed = event.data.message.isError || !!event.data.error ||
            uiProofsOf(event.data.meta).some(p => p.status === 'failed')
        }
        break
      }
      case 'turn/end':
        if (event.data.turn === turn.turn) {
          turn.end = event
          if (model && !model.answer && event.data.reason !== 'completed') model.failed = true
          for (const tool of calls.values()) if (!tool.result) tool.failed = true
          turn = undefined
        }
        break
    }
  }
  return turns
}

export function matches(row: TraceRow, filter: Filter, query: string) {
  if (filter === 'issues' ? !row.failed : filter !== 'all' && filter !== row.kind) return false
  if (!query) return true
  const includes = (s: string) => s.toLowerCase().includes(query)
  if (includes(row.text)) return true
  if (row.kind === 'tool') return includes(row.call.data.name) || includes(row.call.data.arguments) || includes(row.output)
  return row.kind === 'model' && includes(row.request?.data.header.model ?? '')
}

export const uiOp: Record<string,string> = {
  observe: '观察界面', click: '点击控件', fill: '填写内容', press: '键盘输入',
  scroll: '滚动页面', wait: '等待出现', assert: '核对内容', screenshot: '界面截图',
}

export function uiSummary(proof: UiProof) {
  const status = t(proof.status === 'passed' ? '已验证' : proof.status === 'failed' ? '未通过' : '待验证')
  const checks = proof.entries.filter(e => e.op === 'assert' || !e.ok).map(e => e.target).filter(Boolean)
  return [status, proof.target, proof.mobile ? t('窄屏') : '', checks.join('、')].filter(Boolean).join(' · ')
}

export function outputPreview(row: ToolRow) {
  const [proof] = uiProofsOf(row.result?.data.meta)
  if (proof && ['ui_test','plugin_call'].includes(row.call.data.name)) return uiSummary(proof)
  const text = row.output.trimStart()
  if (text.startsWith('{') && text.length < 100_000) {
    try {
      const value = JSON.parse(text)
      if (Array.isArray(value.lines)) {
        return t('读取 {n} 行', { n: value.lines.length }) + '  ' + compact(String(value.lines[0]?.text ?? ''))
      }
      for (const key of ['summary', 'stdout', 'stderr', 'message']) {
        if (typeof value[key] === 'string' && value[key].trim()) return compact(value[key])
      }
      if (typeof value.exitCode === 'number') return t('退出码 {n}', { n: value.exitCode })
    } catch { /* Some tool outputs are plain text starting with a brace. */ }
  }
  return compact(text)
}

export function elapsed(start: number, end?: number) {
  if (end === undefined || end < start) return '—'
  const ms = end - start
  if (ms < 1000) return Math.round(ms) + ' ms'
  if (ms < 60000) return +(ms / 1000).toFixed(1) + ' s'
  const seconds = Math.floor(ms / 1000)
  const pad = (n: number) => String(n).padStart(2, '0')
  return (seconds >= 3600 ? Math.floor(seconds / 3600) + ':' : '') + pad(Math.floor(seconds / 60) % 60) + ':' + pad(seconds % 60)
}

export function turnStatus(reason?: string) {
  switch (reason) {
    case 'completed': return t('已完成')
    case 'cancelled': return t('已取消')
    case 'interrupted': return t('已中断')
    case 'aborted': return t('已终止')
    case 'error': return t('失败')
    default: return t('进行中')
  }
}

export interface Bar {
  turn: TraceTurn
  row: TraceRow
  left: number
  width: number
}

// Turn scale removes idle gaps between turns. Within each turn both scales
// preserve parallel calls. Zero-length events get a minimum width in the view.
export function layoutTrace(turns: readonly TraceTurn[], scale: Scale) {
  const start = turns[0]?.start ?? 0
  let end = start
  const ends = turns.map(turn => {
    let last = turn.end?.time ?? turn.start
    for (const row of turn.rows) last = Math.max(last, row.start, row.end ?? 0)
    end = Math.max(end, last)
    return last
  })
  const bars: Bar[] = []
  turns.forEach((turn, index) => {
    const local = scale === 'turn'
    const duration = Math.max(1, local ? (ends[index] ?? turn.start) - turn.start : end - start)
    const base = local ? index / turns.length : 0
    const unit = 1 / (duration * (local ? turns.length : 1))
    for (const row of turn.rows) {
      const left = base + Math.max(0, row.start - (local ? turn.start : start)) * unit
      const width = Math.max(0, (row.end ?? row.start) - row.start) * unit
      bars.push({ turn, row, left, width })
    }
  })
  return { bars, start, end }
}
