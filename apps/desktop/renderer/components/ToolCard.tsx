import { useState } from 'react'
import type { ReactNode } from 'react'
import type { CardType, ModelMessage, ToolResultMessage } from '@lcode/session'
import { uiProofsOf } from '@lcode/session'
import { uiSummary } from '../store/replayTimeline.ts'
import { t } from '../i18n/index.ts'
import { sessionBridge, type HistoryBodyResult } from '../store/sessionBridge.ts'

export interface ToolCardCall {
  readonly seq: number
  readonly callId: string
  readonly name: string
  readonly card?: string | undefined
  readonly arguments: string
}

export interface ToolCardResult {
  readonly message: ToolResultMessage
  readonly meta?: unknown
  readonly error?: { readonly name: string; readonly code: string } | undefined
}

interface ToolCardProps {
  readonly sessionId: string
  readonly call: ToolCardCall
  readonly result?: ToolCardResult | undefined
  readonly resultSeq?: number | undefined
  /** 测试用初始展开状态；生产默认收起，避免过程信息抢占主内容。 */
  readonly initiallyExpanded?: boolean | undefined
}

type JsonRecord = Record<string, unknown>

function record(value: unknown): JsonRecord | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as JsonRecord) : null
}

function textFromContent(content: ModelMessage['content']): string {
  if (typeof content === 'string') return content
  return content
    .map((block) => (typeof block === 'object' && block !== null && block.type === 'text' ? block.text : ''))
    .filter((text) => text !== '')
    .join('')
}

function jsonRecord(text: string): JsonRecord | null {
  try {
    return record(JSON.parse(text))
  } catch {
    return null
  }
}

function knownCard(value: unknown): CardType | undefined {
  return value === 'generic' || value === 'terminal' || value === 'diff' || value === 'search' || value === 'read' || value === 'web' || value === 'todo'
    ? value
    : undefined
}

function cardType(call: ToolCardCall, result: ToolCardResult | undefined): CardType {
  const meta = record(result?.meta)
  const fromCall = knownCard(call.card)
  const fromMeta = knownCard(meta?.['card'])
  if (fromCall !== undefined) return fromCall
  if (fromMeta !== undefined) return fromMeta
  if (call.name === 'shell') return 'terminal'
  if (call.name === 'read') return 'read'
  if (call.name === 'write' || call.name === 'edit') return 'diff'
  if (call.name === 'glob' || call.name === 'grep' || call.name === 'code_search') return 'search'
  return 'generic'
}

function cardLabel(card: CardType): string {
  return t(
    card === 'terminal'
      ? '运行命令'
      : card === 'diff'
        ? '修改文件'
        : card === 'search'
          ? '搜索文件'
          : card === 'read'
            ? '读取文件'
            : card === 'web'
              ? '打开网页'
              : card === 'todo'
                ? '任务清单'
                : '执行操作',
  )
}

function resultData(result: ToolCardResult | undefined): JsonRecord | null {
  if (result === undefined) return null
  const meta = record(result.meta)
  if (meta !== null && Object.keys(meta).some((key) => key !== 'card' && key !== 'execution')) return meta
  return jsonRecord(textFromContent(result.message.content))
}

function callArgs(call: ToolCardCall): JsonRecord | null {
  return jsonRecord(call.arguments)
}

function summary(call: ToolCardCall, result: ToolCardResult | undefined, card: CardType): string {
  const args = callArgs(call)
  const data = resultData(result)
  if (card === 'terminal') return String(data?.['description'] ?? args?.['description'] ?? args?.['command'] ??
    (result === undefined ? t('命令执行中') : result.message.isError ? t('失败') : call.name))
  if (card === 'read') return String(data?.['path'] ?? args?.['path'] ?? t('文件内容'))
  if (card === 'diff') return String(data?.['path'] ?? args?.['path'] ?? t('文件变更'))
  if (card === 'search') return String(args?.['pattern'] ?? args?.['query'] ?? args?.['path'] ?? t('匹配文件'))
  if (card === 'web') return String(args?.['url'] ?? t('网页内容'))
  if (card === 'todo') {
    const items = Array.isArray(data?.['items']) ? (data['items'] as unknown[]) : Array.isArray(args?.['items']) ? (args['items'] as unknown[]) : []
    const done = items.filter((item) => record(item)?.['status'] === 'done').length
    return t('{done}/{total} 项已完成', { done, total: items.length })
  }
  return String(data?.['summary'] ?? args?.['description'] ?? call.name)
}

function ReadBody({ data }: { readonly data: JsonRecord }): ReactNode {
  const lines = Array.isArray(data['lines']) ? data['lines'] : []
  if (lines.length === 0) return <pre className="toolcard-pre mono">{JSON.stringify(data, null, 2)}</pre>
  return (
    <div className="tool-read-body mono">
      {lines.map((line, index) => {
        const item = record(line)
        return (
          <div className="tool-read-line" key={index}>
            <span className="tool-line-no">{String(item?.['number'] ?? '')}</span>
            <span>{String(item?.['text'] ?? '')}</span>
          </div>
        )
      })}
    </div>
  )
}

function TerminalBody({ data }: { readonly data: JsonRecord }): ReactNode {
  if (data['kind'] === 'background') {
    return (
      <div className="toolcard-text task-job-card">
        <div>{t('已在后台运行')} · <code>{String(data['jobId'] ?? '')}</code></div>
        <div className="toolcard-status">{t('可在右侧任务面板读取输出或停止作业')}</div>
      </div>
    )
  }
  const output = `${String(data['stdout'] ?? '')}${String(data['stderr'] ?? '')}`.trim()
  return (
    <>
      <pre className="toolcard-pre mono">{output || t('（没有输出）')}</pre>
      <div className="toolcard-status">
        {t('退出码')} {String(data['exitCode'] ?? '')}
        {data['timedOut'] === true ? ` · ${t('超时')}` : ''}
        {data['aborted'] === true ? ` · ${t('已中止')}` : ''}
      </div>
    </>
  )
}

function DiffBody({ data }: { readonly data: JsonRecord }): ReactNode {
  const hunks = Array.isArray(data['hunks']) ? data['hunks'] : []
  if (hunks.length === 0) {
    const changes = Array.isArray(data['changes']) ? data['changes'] : []
    return <pre className="toolcard-pre mono">{JSON.stringify(changes.length > 0 ? changes : data, null, 2)}</pre>
  }
  return (
    <div className="tool-diff mono">
      {hunks.map((hunk, index) => {
        const item = record(hunk)
        const oldLines = Array.isArray(item?.['oldLines']) ? item['oldLines'] : []
        const newLines = Array.isArray(item?.['newLines']) ? item['newLines'] : []
        return (
          <div key={index}>
            {oldLines.map((line, lineIndex) => <div className="tool-diff-line del" key={`old-${lineIndex}`}>- {String(line)}</div>)}
            {newLines.map((line, lineIndex) => <div className="tool-diff-line add" key={`new-${lineIndex}`}>+ {String(line)}</div>)}
          </div>
        )
      })}
    </div>
  )
}

function SearchBody({ data }: { readonly data: JsonRecord }): ReactNode {
  const items = data['matches'] ?? data['paths'] ?? data['results']
  if (Array.isArray(items) && !items.length) {
    return <div className="toolcard-status">{String(data['hint'] ?? t('未找到匹配项'))}</div>
  }
  if (Array.isArray(data['matches'])) {
    return (
      <div className="tool-search-body mono">
        {(data['matches'] as unknown[]).map((match, index) => {
          const item = record(match)
          return <div key={index}>{String(item?.['path'] ?? '')}:{String(item?.['line'] ?? '')}:{String(item?.['column'] ?? '')} {String(item?.['text'] ?? '')}</div>
        })}
      </div>
    )
  }
  if (Array.isArray(data['paths'])) return <pre className="toolcard-pre mono">{(data['paths'] as unknown[]).map(String).join('\n')}</pre>
  return <pre className="toolcard-pre mono">{JSON.stringify(data, null, 2)}</pre>
}

function TodoBody({ data }: { readonly data: JsonRecord }): ReactNode {
  const items = Array.isArray(data['items']) ? data['items'] : []
  if (items.length === 0) return <div className="toolcard-status">{t('（清单已清空）')}</div>
  return (
    <div className="tool-todo-body">
      {items.map((item, index) => {
        const todo = record(item)
        const status = String(todo?.['status'] ?? 'pending')
        return (
          <div className={`tool-todo-item tool-todo-${status}`} key={String(todo?.['id'] ?? index)}>
            <span className="tool-todo-mark">{status === 'done' ? '✓' : status === 'in-progress' ? '▸' : '○'}</span>
            <span className="tool-todo-text">{String(todo?.['text'] ?? '')}</span>
          </div>
        )
      })}
    </div>
  )
}

function ResultBody({ card, result }: { readonly card: CardType; readonly result: ToolCardResult }): ReactNode {
  const data = resultData(result)
  if (result.message.isError || result.error) {
    return <pre className="toolcard-pre tool-error mono">{textFromContent(result.message.content)}</pre>
  }
  if (data === null) return <pre className="toolcard-pre mono">{textFromContent(result.message.content)}</pre>
  if (card === 'read') return <ReadBody data={data} />
  if (card === 'terminal') return <TerminalBody data={data} />
  if (card === 'diff') return <DiffBody data={data} />
  if (card === 'search') return <SearchBody data={data} />
  if (card === 'todo') return <TodoBody data={data} />
  return <pre className="toolcard-pre mono">{JSON.stringify(data, null, 2)}</pre>
}

export function ToolCard({ sessionId, call, result, resultSeq, initiallyExpanded = false }: ToolCardProps) {
  const card = cardType(call, result)
  const [expanded, setExpanded] = useState(initiallyExpanded)
  const [why, setWhy] = useState<unknown>(undefined)
  const [whyLoading, setWhyLoading] = useState(false)
  const [whyError, setWhyError] = useState<string | null>(null)
  const [body, setBody] = useState<HistoryBodyResult | null>(null)
  const [bodyLoading, setBodyLoading] = useState(false)
  const [bodyError, setBodyError] = useState<string | null>(null)
  const pending = result === undefined
  const proof = ['ui_test','plugin_call'].includes(call.name) ? uiProofsOf(result?.meta)[0] : undefined
  const meta = record(result?.meta)
  const terminal = card === 'terminal' ? resultData(result) : null
  const skipped = meta?.['skipped']
  const notice = terminal?.['timedOut'] ? t('超时') : terminal?.['aborted'] ? t('已中止')
    : typeof terminal?.['exitCode'] === 'number' && terminal['exitCode'] !== 0 ? t('退出码 {n}', { n: terminal['exitCode'] })
    : typeof skipped === 'number' && skipped > 0 ? t('有 {n} 个子项无法读取', { n: skipped })
    : card === 'search' && meta?.['truncated'] === true ? t('已截断') : ''
  const failed = result?.message.isError === true || !!result?.error || proof?.status === 'failed'

  const loadWhy = (): void => {
    const api = sessionBridge()
    if (api === undefined || whyLoading) return
    setWhyLoading(true)
    setWhyError(null)
    void api.why({ session_id: sessionId, call_seq: call.seq })
      .then(setWhy)
      .catch((error: unknown) => setWhyError(error instanceof Error ? error.message : String(error)))
      .finally(() => setWhyLoading(false))
  }

  const loadBody = (): void => {
    const api = sessionBridge()
    if (api === undefined || resultSeq === undefined || bodyLoading) return
    setBodyLoading(true)
    setBodyError(null)
    void api.body({ session_id: sessionId, seq: resultSeq })
      .then(setBody)
      .catch((error: unknown) => setBodyError(error instanceof Error ? error.message : String(error)))
      .finally(() => setBodyLoading(false))
  }

  return (
    <article className={`toolcard toolcard-${card}${pending ? ' pending' : ''}${failed ? ' failed' : ''}`}>
      <button className="toolcard-head" onClick={() => setExpanded(!expanded)} aria-expanded={expanded}>
        <span className="toolcard-marker">{pending ? '…' : failed ? '!' : notice || proof?.status === 'unverified' ? '–' : '✓'}</span>
        <span className="toolcard-title">{proof || call.name === 'ui_test' ? t('界面验证') : cardLabel(card)}</span>
        <span className="toolcard-summary">{proof ? uiSummary(proof) : call.name === 'ui_test' ?
          String(callArgs(call)?.['target'] ?? '') : summary(call, result, card)}</span>
        {notice && <span className="toolcard-notice">{notice}</span>}
        <span className="toolcard-chevron">{expanded ? '⌃' : '⌄'}</span>
      </button>
      {expanded && (
        <div className="toolcard-content">
          {pending ? <div className="toolcard-pending">{t('正在执行…')}</div> : <ResultBody card={card} result={result} />}
          {result?.error !== undefined && <div className="toolcard-status tool-error">{result.error.code}</div>}
          <details className="toolcard-raw">
            <summary>{t('查看原始参数')}</summary>
            <pre className="toolcard-pre mono">{call.arguments}</pre>
          </details>
          <div className="toolcard-actions">
            <button className="btn" disabled={pending || whyLoading} onClick={loadWhy}>
              {whyLoading ? t('读取中…') : t('为什么')}
            </button>
            {resultSeq !== undefined && (
              <button className="btn" disabled={bodyLoading} onClick={loadBody}>
                {bodyLoading ? t('读取中…') : t('查看完整正文')}
              </button>
            )}
          </div>
          {whyError !== null && <div className="toolcard-feedback tool-error">{whyError}</div>}
          {why !== undefined && <pre className="toolcard-pre toolcard-feedback mono">{JSON.stringify(why, null, 2)}</pre>}
          {bodyError !== null && <div className="toolcard-feedback tool-error">{bodyError}</div>}
          {body !== null && <pre className="toolcard-pre toolcard-feedback mono">{JSON.stringify(body.data, null, 2)}</pre>}
        </div>
      )}
    </article>
  )
}
