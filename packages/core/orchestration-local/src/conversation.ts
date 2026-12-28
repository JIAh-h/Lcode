import type { SessionEvent } from '@lcode/session'
import { parseRecord } from './evidence.ts'
import { intent } from './intent.ts'

const local = /本机|项目|仓库|工作区|代码库|实现位置|当前代码|源码|这个应用|这款产品|(?:这个|该|当前|查看|打开)(?:文件|目录)|[a-z]:\\|(?:^|\s)(?:\.{0,2}\/|~\/)|[\w-]+\.[a-z]{1,8}\b|\b(?:project|repo|workspace|codebase)\b/i
const review = /(?:全面|系统性?|完整|深入|整体|全量).{0,12}(?:审查|检查|分析|梳理|评估|审计|调研)|(?:review|audit) (?:the )?(?:entire|whole)\b/i
const followUp = /刚才|刚刚|之前的|上面|上述|上一轮|这个方案|你的建议|这个思路|earlier|previous|above/i

/** 引导模型选择证据范围，不授予权限，也不把模糊的咨询强制切成工程任务。 */
export function conversationApproach(text: string) {
  const mode = intent(text)
  if (mode === 'work' || mode === 'continue' || mode === 'confirm' || /^\/(?:task|continue-task)\b/.test(text)) return 'work'
  if (review.test(text)) return 'review'
  if (followUp.test(text)) return 'context'
  if (local.test(text)) return 'project'
  if (mode === 'chat' || /^(?:请问|请|帮我)?\s*(?:什么是|解释(?:一下)?|介绍(?:一下)?|讲讲|what (?:is|are) |explain )|是什么[?？。 ]*$/i.test(text)) return 'direct'
  return 'auto'
}

const guidance = {
  direct: '优先直接回答。通用知识和寒暄不需要查看本地项目。',
  context: '先结合已有对话回应用户的追问，只核实影响判断且缺失的事实。',
  project: '先复用已有证据。仅针对问题缺少的项目事实定位相关入口，取得依据后回答。',
  review: '按用户指定的审查范围分阶段取证。说明覆盖范围、关键发现和未检查的部分。',
  work: '沿用已确认的目标和已有进展，按需定位、执行并验证。复杂工作先用一句话说明处理方向。',
  auto: '',
}

function object(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? value as Record<string, unknown> : {}
}

/** 看实际命中位置和内容，忽略关键词、排序与相似度分数。未知结果不推断为零命中。 */
function evidence(name: string, result: SessionEvent<'tool/result'>): string[] | undefined {
  const { meta, message, error } = result.data
  if (message.isError || error) return undefined
  const fields = name === 'grep' ? 'matches' : name === 'glob' ? 'paths' : name === 'code_search' ? 'results' : undefined
  if (!fields) return undefined
  const body = object(meta)
  const data = Array.isArray(body[fields]) ? body : parseRecord(message.content)
  const items = data[fields]
  if (!Array.isArray(items) || data['skipped'] || data['truncated']) return undefined
  const keys: string[] = []
  for (const item of items) {
    if (typeof item === 'string') { keys.push(item); continue }
    const hit = object(item)
    if (typeof hit['path'] !== 'string') return undefined
    keys.push(JSON.stringify([hit['path'], hit['line'] ?? hit['startLine'], hit['text'] ?? hit['snippet']]))
  }
  return keys
}

/** 仅装配到当前请求尾部。用户插话、非搜索操作或不可判定的结果都会打断连续计数。 */
export function conversationGuidance(events: readonly SessionEvent[]): string {
  const at = events.findLastIndex(e => e.type === 'turn/start' || e.type === 'turn/end' || e.type === 'user/message')
  const user = events[at]
  if (user?.type !== 'user/message') return ''
  const seen = new Set<string>()
  let stale = 0
  let call: SessionEvent<'tool/call'> | undefined
  let requested = false
  for (let i = at + 1; i < events.length; i++) {
    const event = events[i]!
    if (event.type === 'request/header') requested = true
    if (event.type === 'tool/call') call = event
    if (event.type !== 'tool/result') continue
    const hits = call && call.data.callId === event.data.message.toolCallId ? evidence(call.data.name, event) : undefined
    call = undefined
    if (!hits) { seen.clear(); stale = 0; continue }
    stale = hits.every(hit => seen.has(hit)) ? stale + 1 : 0
    for (const hit of hits) seen.add(hit)
  }
  if (stale >= 3 && !call) {
    return '最近几次连续检索没有获得新的匹配内容。先归纳已有证据；仍有缺口时检查路径、过滤条件或换一种定位方法，避免继续同义搜索。'
  }
  if (requested) return ''
  const content = user.data.content
  if (typeof content === 'string') return guidance[conversationApproach(content.trim())]
  let text = ''
  for (const block of content) {
    if (block.type !== 'text') return ''
    text += ' ' + block.text
  }
  return guidance[conversationApproach(text.trim())]
}
