import type { ContentBlock, ModelMessage, SessionEvent } from '@lcode/session'

export interface HistorySnapshot {
  readonly header: unknown
  readonly messages: readonly ModelMessage[]
  readonly chunks: readonly unknown[]
  readonly toolCalls: readonly ReplayToolCall[]
  readonly decisions: readonly unknown[]
}

export interface ReplayToolCall {
  readonly call: {
    readonly seq: number
    readonly call_id: string
    readonly name: string
    readonly card?: string | undefined
    readonly arguments: string
  }
  readonly result?: {
    readonly role: 'user'
    readonly toolCallId: string
    readonly content: string | readonly ContentBlock[]
    readonly isError: boolean
  } | undefined
}

export interface HistoryBodyResult {
  readonly bytes: number
  readonly ref: string
  readonly data: unknown
}

export interface SessionMeta {
  readonly session_id: string
  readonly workspace: string | null
  readonly title: string
  readonly status: 'idle' | 'busy' | 'waiting-approval' | 'error'
  readonly last_seq: number
  readonly updated_at: number
  readonly created_at: number
  readonly deleted_at: number | null
  readonly archived_at: number | null
  /**
   * 会话角色（docs/26 §4.4）。侧栏据此分组：Router 打标、worker 归到父会话下。
   *
   * 可选：老索引（迁移 v2 之前）没有这一列，按普通会话处理。
   */
  readonly role?: 'router' | 'worker' | 'normal' | undefined
  /** worker 的父会话（Router 的 session_id）；普通会话为 null */
  readonly parent_session?: string | null | undefined
}

/** 回收站条目（永久归档后的文件；到期后可被清理，不可恢复） */
export interface TrashEntry {
  readonly session_id: string
  readonly path: string
  readonly bytes: number
  readonly deleted_at: number
  /** 展示用内容标签（首条用户消息或标题）；旧条目可能为空 */
  readonly label: string
  readonly expires_in_ms: number
}

export interface OpenedSession {
  readonly meta: SessionMeta
  readonly stream?: { readonly through: number; readonly text: string; readonly reasoning: boolean }
  /** 首屏只包含最后若干轮（按 turn 边界切），更早的用 `history()` 补取 */
  readonly events: readonly SessionEvent[]
  /** 更早还有内容：决定是否显示"加载更早" */
  readonly has_more_events?: boolean
  /** 会话正文只读取 events，直接调用 open 时仍返回完整派生历史。 */
  readonly history?: { readonly messages: readonly ModelMessage[] }
  readonly repaired: boolean
  readonly closers: readonly SessionEvent[]
  readonly last_turn_errored?: boolean
}

/** 各目录占用（字节）。字段对齐 `storage.storageUsage()`。 */
export interface StorageUsage {
  readonly sessions: number
  readonly trash: number
  readonly cache: number
  readonly exports: number
  readonly index: number
  readonly total: number
}

/** 记忆文件信息（设置页「记忆」分区） */
export interface MemoryFileInfo {
  readonly name: string
  readonly path: string
  readonly chars: number
  readonly lines: number
  readonly updatedAt: number
  readonly truncated: boolean
}

/** 当前生效的记忆快照；`injected` 是真正会进系统提示词的文本 */
export interface MemorySnapshot {
  readonly user: MemoryFileInfo | null
  readonly project: readonly MemoryFileInfo[]
  readonly injected: string
  readonly injectedChars: number
}

export interface SessionBridge {
  list(input?: { readonly limit?: number; readonly cursor?: string; readonly includeDeleted?: boolean }): Promise<{
    readonly items: readonly SessionMeta[]
    readonly nextCursor?: string | undefined
  }>
  trash(): Promise<{ readonly items: readonly TrashEntry[]; readonly total_bytes: number }>
  emptyTrash(): Promise<unknown>
  /** 各目录真实占用（设置页「记忆」分区）；主进程尚未就绪时可能缺省 */
  storageUsage?(): Promise<StorageUsage>
  create(input: unknown): Promise<{ readonly session_id: string; readonly last_seq: number }>
  open(sessionId: string, view?: 'conversation'): Promise<OpenedSession>
  /**
   * 取一段更早的历史（"加载更早"）。
   *
   * `before_seq` 传当前已显示内容的最小 seq；服务端按**轮边界**向前取，
   * 保证不会把某一轮切成两半。
   */
  pageHistory(input: { readonly session_id: string; readonly before_seq: number }): Promise<{
    readonly events: readonly SessionEvent[]
    readonly has_more_events: boolean
  }>
  delete(input: { readonly session_id: string }): Promise<unknown>
  restore(input: { readonly session_id: string }): Promise<unknown>
  rename(input: { readonly session_id: string; readonly title: string }): Promise<{ readonly session_id: string; readonly title: string }>
  purge(input: { readonly session_id: string; readonly force?: boolean }): Promise<unknown>
  export(input: { readonly session_id: string; readonly format: 'jsonl' | 'md' | 'bundle' }): Promise<{
    readonly path: string
    readonly bytes: number
    readonly sha256: string
  }>
  import(input: { readonly path: string; readonly title?: string }): Promise<{
    readonly session_id: string
    readonly last_seq: number
    readonly imported_events: number
  }>
  fork(input: { readonly source_session_id: string; readonly boundary: number }): Promise<{ readonly session_id: string }>
  history(input: { readonly session_id: string; readonly up_to_seq: number }): Promise<HistorySnapshot>
  diff?(input: { readonly session_id: string; readonly seq: number }): Promise<unknown>
  body(input: { readonly session_id: string; readonly seq: number }): Promise<HistoryBodyResult>
  why(input: { readonly session_id: string; readonly call_seq: number }): Promise<unknown>
  checkpoints(input: { readonly session_id: string }): Promise<readonly { readonly turn: number; readonly end_seq: number; readonly ended_at: number; readonly reason: string }[]>
  fileCheckpoints(input: { readonly session_id: string }): Promise<readonly FileCheckpointMeta[]>
  restoreCheckpoint(input: { readonly session_id: string; readonly checkpoint_id: string }): Promise<{ readonly restoredPaths: readonly string[]; readonly removedPaths: readonly string[]; readonly unrestoredPaths?: readonly string[] }>
  /** 编辑后重发：回退该提问之后的日志与文件改动，再重新发送 */
  rewindSend(input: {
    readonly session_id: string
    readonly to_seq: number
    readonly text: string
    readonly skills?: readonly string[]
    readonly images?: readonly { readonly mediaType: string; readonly data: string }[]
  }): Promise<{
    readonly accepted: true
    readonly rewind: {
      readonly discarded: number
      readonly restored: readonly string[]
      readonly removed: readonly string[]
      readonly unrestored: readonly string[]
    }
  }>
  /** 重试最后一轮：只允许没有工具副作用的回合，清掉失败回答后原样重发 */
  retryTurn(input: { readonly session_id: string }): Promise<{
    readonly accepted: true
    readonly retry: { readonly discarded: number }
  }>
  /** 输入框状态栏：上下文占用估算（2 字符/token） */
  contextUsage(sessionId: string): Promise<SessionContextUsage>
  /** 手动压缩较早历史；摘要由当前默认模型生成 */
  compact(sessionId: string): Promise<CompactResult>
  /** 压缩预览：生成摘要并展示范围，不修改日志 */
  compactPreview(input: { readonly session_id: string; readonly keep_recent_turns?: number }): Promise<CompactionPreview>
  compactApply(input: { readonly session_id: string; readonly preview_id: string }): Promise<CompactResult>
  compactUndo(input: { readonly session_id: string; readonly compaction_id: string }): Promise<{ readonly status: 'undone' | 'not-found' | 'not-visible' | 'not-completed' }>
  /** 固定/屏蔽某一轮 */
  marker(input: { readonly session_id: string; readonly target_seq: number; readonly pinned?: boolean; readonly muted?: boolean }): Promise<{ readonly target_seq: number; readonly pinned: boolean; readonly muted: boolean }>
  onEvent(handler: (payload: unknown) => void): () => void
  onChunks(handler: (payload: unknown) => void): () => void
  onTurnFailed(handler: (payload: unknown) => void): () => void
  onChanged(handler: (payload: unknown) => void): () => void
}

export interface AgentBridge {
  send(input: {
    readonly session_id: string
    readonly text: string
    readonly skills?: readonly string[]
    readonly images?: readonly { readonly mediaType: string; readonly data: string }[]
  }): Promise<{ readonly accepted: true; readonly queue_id: string }>
  steer(input: { readonly session_id: string; readonly text: string; readonly mode?: 'soft' | 'interrupt' | undefined }): Promise<{ readonly accepted: true; readonly mode: 'steered' | 'interrupted' | 'queued' }>
  queue: {
    list(input: { readonly session_id: string }): Promise<{ readonly items: readonly QueuedMessage[] }>
    edit(input: { readonly session_id: string; readonly queue_id: string; readonly text: string }): Promise<{ readonly updated: boolean }>
    remove(input: { readonly session_id: string; readonly queue_id: string }): Promise<{ readonly removed: boolean }>
    clear(input: { readonly session_id: string }): Promise<{ readonly removed: number }>
    guide(input: { readonly session_id: string; readonly queue_id: string; readonly mode?: 'soft' | 'interrupt' | undefined }): Promise<{ readonly guided: boolean }>
  }
  cancel(sessionId: string): Promise<unknown>
  resume(sessionId: string): Promise<unknown>
}

export interface SessionContextUsage {
  readonly contextWindowTokens: number | null
  readonly usedTokens: number
  readonly percent: number | null
  readonly usageSource: 'provider' | 'mixed' | 'estimate'
  readonly measurement: {
    readonly revision: number
    readonly surfaceTokens: number
    readonly systemTokens: number
    readonly toolSchemaTokens: number
    readonly imageTokens: number
    readonly summaryTokens: number
    readonly total: number
    readonly observedInputTokens: number
    readonly observedOutputTokens: number
    /** 命中提示缓存的输入 token（docs/09 §3.2.3） */
    readonly cachedInputTokens?: number | undefined
    /** 模型是否真的回传过缓存字段（false 时 UI 显示 `—` 而非 0%） */
    readonly cacheReported?: boolean | undefined
    readonly providerTotal?: number | undefined
    readonly providerDeltaTokens?: number | undefined
  }
  readonly provenance: {
    readonly sources: readonly string[]
    readonly contextTokens: number
    readonly skills: readonly { readonly id: string; readonly name: string }[]
    readonly images: number
    readonly summary: boolean
  }
  readonly compaction: {
    readonly compactionId: string
    readonly originalChars: number
    readonly summaryChars: number
    readonly shadowedSeqs: readonly number[]
    readonly canUndo: boolean
  } | null
}

export interface CompactionPreview {
  readonly previewId: string
  readonly summary: string
  readonly plan: {
    readonly start: 0
    readonly end: number
    readonly prefixChars: number
    readonly keptItems: number
    readonly compactedItems: number
    readonly totalItems: number
    readonly keptTurns: number
    readonly totalTurns: number
    readonly pinnedTurns: number
  }
  readonly originalChars: number
  readonly summaryChars: number
  readonly revision: number
}

export interface CompactResult {
  readonly status: 'compacted' | 'not-beneficial' | 'invalid-range' | 'tool-boundary' | 'active-transaction' | 'pinned-turn'
  readonly originalChars: number
  readonly summaryChars: number
  readonly compactionId?: string | undefined
}

export interface WorkspaceGitInfo {
  readonly isRepo: boolean
  readonly branch: string | null
  readonly mode: 'local' | 'worktree'
}

export type GitFileKind = 'modified' | 'added' | 'deleted' | 'renamed' | 'copied' | 'untracked' | 'conflicted'

export interface GitStatusFile {
  readonly path: string
  readonly oldPath?: string | undefined
  readonly index: string
  readonly worktree: string
  readonly raw: string
  readonly kind: GitFileKind
  readonly staged: boolean
  readonly unstaged: boolean
  readonly untracked: boolean
  readonly conflicted: boolean
  readonly additions?: number | undefined
  readonly deletions?: number | undefined
}

export interface WorkspaceGitStatus extends WorkspaceGitInfo {
  readonly files: readonly GitStatusFile[]
  readonly total: number
  readonly truncated: boolean
}

export interface GitBranchList {
  readonly branches: readonly string[]
  readonly current: string | null
}

export type GitSwitchResult =
  | { readonly ok: true; readonly info: WorkspaceGitInfo }
  | { readonly ok: false; readonly code: 'dirty'; readonly files: readonly GitStatusFile[]; readonly total: number }

export type GitDiffLineKind = 'context' | 'add' | 'delete' | 'meta'

export interface GitDiffLine {
  readonly kind: GitDiffLineKind
  readonly oldLine: number | null
  readonly newLine: number | null
  readonly text: string
}

export interface GitDiffPart {
  readonly staged: boolean
  readonly binary: boolean
  readonly lines: readonly GitDiffLine[]
  readonly truncated: boolean
}

export interface GitDiffResult {
  readonly path: string
  readonly untracked: boolean
  readonly parts: readonly GitDiffPart[]
}

export interface GitDiffInput {
  readonly workspace: string
  readonly path: string
  readonly oldPath?: string | undefined
  readonly staged: boolean
  readonly unstaged: boolean
  readonly untracked: boolean
}

export interface WorkspaceTreeResult {
  readonly entries: readonly string[]
  readonly truncated: boolean
  readonly isRepo: boolean
}

export interface FilePreviewResult {
  readonly path: string
  readonly size: number
  readonly binary: boolean
  readonly truncated: boolean
  readonly text: string
}

export interface WorkspaceInfoBridge {
  gitInfo(path: string): Promise<WorkspaceGitInfo>
  gitStatus(path: string): Promise<WorkspaceGitStatus>
  gitBranches(path: string): Promise<GitBranchList>
  gitSwitch(input: { readonly workspace: string; readonly branch: string; readonly allowDirty?: boolean | undefined }): Promise<GitSwitchResult>
  gitDiff(input: GitDiffInput): Promise<GitDiffResult>
  tree(path: string): Promise<WorkspaceTreeResult>
  readFile(input: { readonly workspace: string; readonly path: string }): Promise<FilePreviewResult>
}

export function workspaceInfoBridge(): WorkspaceInfoBridge | undefined {
  return (globalThis as unknown as { lcode?: { workspace?: WorkspaceInfoBridge } }).lcode?.workspace
}

export interface FileCheckpointMeta {  readonly checkpointId: string
  readonly turn: number
  readonly endSeq: number
  readonly createdAt: number
  readonly files: readonly { readonly path: string; readonly bytes: number }[]
  readonly trackedPaths: readonly string[]
  readonly partial: boolean
  readonly skipped: readonly { readonly path: string; readonly reason: string }[]
}

export interface QueuedMessage {
  readonly queue_id: string
  readonly content: readonly ContentBlock[]
}

/** P3 活动任务桥：资源只存在于当前桌面主进程，不由新开进程恢复。 */
export interface TaskBridge {
  list(input: { readonly session_id: string }): Promise<unknown>
  readJob(input: { readonly session_id: string; readonly job_id: string; readonly since_offset?: number }): Promise<unknown>
  killJob(input: { readonly session_id: string; readonly job_id: string }): Promise<unknown>
  readTerminal(input: { readonly session_id: string; readonly terminal_id: string; readonly since_offset?: number }): Promise<unknown>
  closeTerminal(input: { readonly session_id: string; readonly terminal_id: string }): Promise<unknown>
}

export interface PlanBridge {
  enter(input: { readonly session_id: string }): Promise<unknown>
  confirm(input: { readonly session_id: string }): Promise<unknown>
  cancel(input: { readonly session_id: string }): Promise<unknown>
}

export interface WorkspaceTrustBridge {
  list(): Promise<readonly { readonly path: string; readonly trustedAt: number }[]>
  set(input: { readonly workspace: string; readonly trusted: boolean; readonly session_id?: string }): Promise<{ readonly workspace: string; readonly trusted: boolean }>
}

export interface AttachmentBridge {
  read(input: { readonly hash: string; readonly media_type: string }): Promise<{ readonly media_type: string; readonly data: string }>
}

export function attachmentBridge(): AttachmentBridge | undefined {
  return (globalThis as unknown as { lcode?: { attachments?: AttachmentBridge } }).lcode?.attachments
}

export function sessionBridge(): SessionBridge | undefined {
  return (globalThis as unknown as { lcode?: { session?: SessionBridge } }).lcode?.session
}

// 工作台和消息流各自订阅实时事件，但共享同一次历史加载。请求结束即释放，重试重新读盘。
const pendingOpens = new Map<string, Promise<OpenedSession>>()
export function openSessionSnapshot(api: Pick<SessionBridge, 'open'>, sessionId: string): Promise<OpenedSession> {
  const pending = pendingOpens.get(sessionId)
  if (pending !== undefined) return pending
  const opening = api.open(sessionId, 'conversation').finally(() => pendingOpens.delete(sessionId))
  pendingOpens.set(sessionId, opening)
  return opening
}

export function agentBridge(): AgentBridge | undefined {
  return (globalThis as unknown as { lcode?: { agent?: AgentBridge } }).lcode?.agent
}

export function taskBridge(): TaskBridge | undefined {
  return (globalThis as unknown as { lcode?: { tasks?: TaskBridge } }).lcode?.tasks
}

export function planBridge(): PlanBridge | undefined {
  return (globalThis as unknown as { lcode?: { plan?: PlanBridge } }).lcode?.plan
}

export function workspaceTrustBridge(): WorkspaceTrustBridge | undefined {
  return (globalThis as unknown as { lcode?: { workspaceTrust?: WorkspaceTrustBridge } }).lcode?.workspaceTrust
}

export function notifySessionChanged(): void {
  window.dispatchEvent(new Event('lcode:session-changed'))
}
