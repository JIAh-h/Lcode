import type { SessionService, TokenUsage } from '@lcode/session'
import type {} from '@lcode/context'

export interface CompactionResult {
  readonly status: 'compacted' | 'not-beneficial' | 'invalid-range' | 'tool-boundary' | 'active-transaction' | 'pinned-turn'
  readonly compactionId?: string | undefined
  readonly originalChars: number
  readonly summaryChars: number
  readonly shadowedSeqs: readonly number[]
  /** 被遮蔽内容的 token 数（实测优先，缺失时用估算；见 docs/09 §3.2.5） */
  readonly shadowedTokens?: number | undefined
  /** 摘要本身的 token 数 */
  readonly summaryTokens?: number | undefined
}

export interface CompactionUndoResult {
  readonly status: 'undone' | 'not-found' | 'not-visible' | 'not-completed'
  readonly restoredSeqs: readonly number[]
}

/** CompactionService —— 执行可审计的追加式 surface replace 事务。 */
export interface CompactionService {
  compact(input: {
    readonly session: SessionService
    readonly summary: string
    readonly start?: number | undefined
    readonly end?: number | undefined
    readonly trigger?: 'manual' | 'threshold' | 'overflow' | undefined
    /**
     * 摘要请求的真实用量（来自提供方回传的 `usage`）。
     *
     * 有它才能回答「这次压缩花了多少、命中多少缓存」——用字符数估不出来。
     * 提供方不返回 usage 时省略，此时压缩照常进行，只是统计缺一项。
     */
    readonly usage?: TokenUsage | undefined
    /** 摘要用的提供方与模型（排查「哪个模型压的」） */
    readonly provider?: string | undefined
    readonly model?: string | undefined
  }): CompactionResult
  /** 撤销一次摘要仍在当前表面上的压缩；原始事件从未删除。 */
  undo(input: {
    readonly session: SessionService
    readonly compactionId: string
  }): CompactionUndoResult
}

/** ctx key 声明（合并进 @lcode/context） */
declare module '@lcode/context' {
  interface Services {
    compaction: CompactionService
  }
}
