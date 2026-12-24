import type { JsonValue } from '@lcode/util'

export type WorkerCheck =
  | { readonly kind: 'fileExists' | 'fileChanged' | 'changesWithin'; readonly path: string }
  | { readonly kind: 'fileContains'; readonly path: string; readonly text: string }
  | { readonly kind: 'commandSucceeded'; readonly command: string }

export interface WorkerAcceptance {
  readonly status: 'passed' | 'failed' | 'unverified'
  readonly reasons: readonly string[]
}

export interface TaskSpec {
  readonly protectedPaths?: readonly string[]
  readonly deliverables?: readonly string[]
  /** 与交付项一一对应，分别指向原验收条件和用户要求先完成的交付项（从 0 开始）。 */
  readonly deliverablePlan?: readonly { readonly check?: number; readonly after?: number }[]
  readonly suggestions?: readonly string[]
  readonly repairLimit?: number
  readonly budget?: {
    readonly seconds: number
    readonly tokens: number
    readonly cost?: number
    readonly inputRate?: number
    readonly outputRate?: number
  }
  readonly automatic?: boolean
  readonly goal: string
  readonly constraints: readonly string[]
  readonly checks: readonly WorkerCheck[]
  readonly repairOnce: boolean
  readonly todos: readonly TodoItem[]
}

export interface TaskReview {
  readonly uiChecks?: readonly { target: string; status: 'passed' | 'failed' | 'unverified'; assertions: string[] }[]
  readonly regressions?: readonly string[]
  readonly failure?: 'approval' | 'budget' | 'unsafe' | 'stalled' | 'missing' | 'failed' | 'review'
  readonly results?: readonly WorkerAcceptance[]
  readonly usage?: { readonly elapsedMs: number; readonly tokens: number; readonly cost?: number; readonly incomplete: boolean }
  readonly observedChecks?: readonly WorkerCheck[]
  readonly turn: number
  readonly status: WorkerAcceptance['status'] | 'blocked'
  readonly reasons: readonly string[]
  readonly changedPaths: readonly string[]
  readonly warnings: readonly string[]
}

export interface TaskProgress extends TaskSpec, Omit<TaskReview, 'status'> {
  readonly status: TaskReview['status'] | 'running' | 'interrupted'
  readonly repairs: number
  readonly phase?: 'planning' | 'executing' | 'verifying' | 'repairing'
}

/**
 * ────────────────────────────────────────────────────────────────
 * Lcode 事件数据模型（文档 06 §2 + 22 §5 字段字典 + 22 §6 枚举）
 * ────────────────────────────────────────────────────────────────
 * SessionEventMap 是**开放**接口（声明合并）：插件可新增日志事件而不改内核（06 §2.2）。
 * 因为开放，switch (event.type) 不能用 assertNever，必须写 default 兜底（06 §2.3）。
 */

// ─────────── 枚举（22 §6） ───────────

/** 轮结束原因（22 §6.2 会话/agent 状态） */
export type TurnEndReason = 'completed' | 'cancelled' | 'interrupted' | 'aborted' | 'error'

/** 审批结果四态（22 §6.5；rejected 与 cancelled 是两个不同的事实，不得合并） */
export type ApprovalResult = 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'

/** 工具卡片类型（22 §6.3） */
export type CardType = 'generic' | 'terminal' | 'diff' | 'search' | 'read' | 'web' | 'todo'

/** agent 状态（20 §5.4 AgentHandle） */
export type AgentStatus = 'idle' | 'running' | 'waiting-approval' | 'cancelled'

/**
 * 会话角色（docs/26 §4.4）。
 *
 * - `normal`：普通会话，什么都能做。
 * - `router`：跨会话调度者，**不持有执行工具**（读所有消息、提示注入面最大）。
 * - `worker`：由 Router 派发的独立任务，有完整执行工具但**不能再派发**。
 */
export type SessionRole = 'router' | 'worker' | 'normal'

/** 请求快照原因（06 待补充完整集合，骨架先列已知值） */
export type RequestHeaderReason = 'new-epoch' | 'continuation' | 'model-switch'

/** 被审批的**动作**（12 §5.4：意图化摘要，不是 JSON dump） */
export interface ApprovalAction {
  readonly tool: string
  /** 一句人能看懂的话（"把 > 写到 /Users/you/other/.env"），不是参数原文 */
  readonly summary: string
  readonly argv?: readonly string[] | undefined
  readonly cwd?: string | undefined
}

/**
 * 这条请求**凭什么被提出来**（12 §5.4）。
 *
 * 四选一，因为"为什么问你"本身是用户判断要不要放行的关键信息：
 * 是预设规定的？是某条策略加的？还是守卫要求的？
 */
export interface ApprovalBasis {
  readonly source: 'preset' | 'waterfall' | 'guard' | 'delegation'
  readonly reason: string
  /** `source === 'preset'` 时给出档位名（如「标准」） */
  readonly presetName?: string | undefined
}

/** 一处受影响的文件 */
export interface ApprovalPathImpact {
  readonly path: string
  readonly mode: 'read' | 'write'
  /**
   * **是否在工作区之外**。
   *
   * 这个字段是 T1 的最后一道防线：UI **必须**把它显著标出来（21 §6.2 的
   * `EP-OUTSIDE_WORKSPACE` 要求"弹出询问框并显著标出工作区外"）。
   */
  readonly outsideWorkspace: boolean
}

/**
 * 审批展示的影响面（12 §5.4）。
 *
 * 三段（action / basis / impact）**缺一不可**（`SEC-APPROVAL-003`）：
 * 用户要在**不点开工具参数**的情况下看懂"它要干什么、为什么要问、会碰到什么"。
 */
export interface Impact {
  readonly paths?: readonly ApprovalPathImpact[] | undefined
  /** 出站的域名；`url` 额外展示完整请求地址（web 工具），用户才能看见路径/查询里的数据。 */
  readonly network?: {
    readonly domains: readonly string[]
    readonly url?: string | undefined
    /** 联网授权覆盖范围：一次性命令或持久终端会话。 */
    readonly scope?: 'call' | 'terminal' | undefined
  } | undefined
  /** 涉及的**环境变量名**（**只给名字不给值**——值可能含凭据，I7） */
  readonly env?: readonly string[] | undefined
  /** 沙箱档位变化（放宽档位本身是需要审批的动作之一，12 §9.3 ⑤） */
  readonly sandboxChange?: { readonly from: string; readonly to: string } | undefined
  /**
   * 当前动作无法获得系统级沙箱约束时的实际状态。
   *
   * 它与 `sandboxChange` 不同：前者描述“本次根本没有强制边界”，后者描述“用户
   * 请求把某个档位调宽”。两者混为一谈会让审批界面把降级误读成用户主动提权。
   */
  readonly sandbox?: { readonly status: 'degraded'; readonly mechanism: string; readonly reason: string } | undefined
  readonly processScope?: string | undefined
}

// ─────────── 消息与内容块 ───────────

export type ContentBlock =
  | { readonly type: 'text'; readonly text: string }
  /** 旧格式：图片 base64 直接内联在日志里（导入的历史仍可能长这样）。 */
  | { readonly type: 'image'; readonly mediaType: string; readonly data: string }
  /**
   * 新格式：图片以内容寻址文件保存，日志只留引用。
   *
   * 请求构建时由宿主把 `image-ref` 解析成 `image`；渲染层通过附件接口按需取缩略图。
   * 这样长会话的 JSONL、导出和回放不再被 base64 撑大。
   */
  | { readonly type: 'image-ref'; readonly mediaType: string; readonly hash: string; readonly bytes?: number | undefined; readonly name?: string | undefined }
  /**
   * 文件/文件夹附件：正文内容在宿主侧读取并随消息进入请求，界面只显示名称。
   *
   * 内容在 `buildUserContent` 里按上限截断（二进制只留说明），所以日志不会被
   * 任意大文件撑爆；用户仍可用路径让模型继续用 read/grep 读取完整内容。
   */
  | {
      readonly type: 'file-ref'
      readonly kind: 'file' | 'folder'
      readonly path: string
      readonly name: string
      readonly content: string
      readonly bytes?: number | undefined
      readonly truncated?: boolean | undefined
      readonly binary?: boolean | undefined
      readonly entries?: number | undefined
    }
  /** 用户显式选择的技能：instructions 进入模型上下文，界面只显示 name。 */
  | { readonly type: 'skill'; readonly id: string; readonly name: string; readonly instructions: string }
  | { readonly type: 'tool_use'; readonly id: string; readonly name: string; readonly input: JsonValue }
  | {
      readonly type: 'tool_result'
      readonly toolCallId: string
      readonly content: string | readonly ContentBlock[]
      readonly isError: boolean
    }

export interface UserMessage {
  readonly role: 'user'
  readonly content: string | readonly ContentBlock[]
}

export interface AssistantMessage {
  readonly role: 'assistant'
  readonly content: readonly ContentBlock[]
  /** 来源标注（provider / model），来自适配器 */
  readonly provider?: string
  readonly model?: string
}

export interface ToolResultMessage {
  readonly role: 'user'
  readonly toolCallId: string
  readonly content: string | readonly ContentBlock[]
  readonly isError: boolean
}

/** 模型可见消息：三种角色（文档 06 §2.2：表面只含这三类） */
export type ModelMessage = UserMessage | AssistantMessage | ToolResultMessage

export interface TokenUsage {
  readonly input: number
  readonly output: number
  readonly cacheRead?: number
  readonly cacheWrite?: number
  readonly total?: number
}

/** 待办项（todo/write 整表快照，last-write-wins，06 §2.2） */
export interface TodoItem {
  readonly id: string
  readonly text: string
  readonly status: 'pending' | 'in-progress' | 'done'
}

/** 用户可确认、可回放的实施计划。计划本身不产生文件或进程副作用。 */
export interface PlanArtifact {
  readonly summary: string
  readonly steps: readonly string[]
  readonly risks?: readonly string[] | undefined
}

// ─────────── 流协议（闭合联合） ───────────

/**
 * StreamChunk：流式协议是 provider 与内核之间的**严格契约**（06 §2.3）。
 * 闭合联合——加变体必须让所有处理者编译失败，而不是静默漏处理。
 */
export type StreamChunk =
  | { readonly type: 'text-delta'; readonly text: string }
  | { readonly type: 'reasoning-delta'; readonly text: string }
  | { readonly type: 'tool-call-delta'; readonly callId: string; readonly name: string; readonly argsDelta: string }
  | { readonly type: 'usage'; readonly usage: TokenUsage }
  | { readonly type: 'done'; readonly message: AssistantMessage; readonly usage?: TokenUsage }

/**
 * 一次模型请求中模型可见的工具定义。
 *
 * 它有意不复用 `@lcode/tools` 的 `ToolSchema`：session 是更底层的事实层，
 * 只能持有无损 JSON 快照，不能反向依赖工具运行时。
 */
export interface RequestToolSnapshot {
  readonly name: string
  readonly description: string
  readonly inputSchema: JsonValue
}

/**
 * 请求快照（`request/header` 事件）。
 *
 * 指纹负责快速比较 epoch；`system` / `tools` 是审计重放所需的权威副本。
 * 只保存指纹会让历史界面只能证明"配置变过"，却无法还原模型实际看到的输入。
 */
export interface EpochHeader {
  readonly provider: string
  readonly model: string
  readonly system: string
  readonly tools: readonly RequestToolSnapshot[]
  readonly systemFingerprint: string
  readonly toolsFingerprint: string
}

/** 装配请求时已读取的事件边界和附件解析结果。只保存引用。 */
export interface RequestProjectionSnapshot {
  readonly throughSeq: number
  readonly activeFromSeq: number
  readonly missingImages: readonly { readonly hash: string; readonly mediaType: string }[]
}

/** request/context 事件载荷（骨架：外部上下文来源清单） */
export interface RequestContext {
  readonly sources: readonly string[]
}

// ─────────── 事件词汇表 ───────────

/**
 * 事件判别字段 → data 载荷（开放，声明合并扩展）：
 *
 *   declare module '@lcode/session' {
 *     interface SessionEventMap {
 *       'myplugin/custom': { foo: string }
 *     }
 *   }
 */
export interface SessionEventMap {
  'task/started': TaskSpec & {
    readonly turn: number
    readonly originTurn: number
    readonly baseline: readonly (readonly [string, string])[]
  }
  'task/evaluated': TaskReview
  'task/repair': { readonly turn: number; readonly step: number; readonly reasons: readonly string[] }
  // ─────────── 结构边界 ───────────
  'turn/start': { readonly turn: number; readonly resumedFrom?: number }
  'turn/end': { readonly turn: number; readonly reason: TurnEndReason; readonly recoverable?: boolean; readonly errorCode?: string }
  'step/start': { readonly turn: number; readonly step: number }
  'step/end': { readonly turn: number; readonly step: number }

  // ─────────── 表面事件（会产生模型可见消息） ───────────
  'user/message': UserMessage
  'assistant/message': {
    readonly turn: number
    readonly step: number
    readonly message: AssistantMessage
    readonly usage?: TokenUsage
    /** 流式被打断但有可见内容时为 true */
    readonly interrupted?: true
  }
  'tool/result': {
    readonly turn: number
    readonly step: number
    readonly message: ToolResultMessage
    readonly error?: { readonly name: string; readonly code: string }
    /** 可重放的 UI 元数据（如 diff 的 hunk） */
    readonly meta?: JsonValue
  }

  // ─────────── 日志事件（不进模型历史） ───────────
  'assistant/chunk': { readonly turn: number; readonly step: number; readonly chunk: StreamChunk }
  'tool/call': {
    readonly turn: number
    readonly step: number
    readonly callId: string
    readonly name: string
    /** 工具声明的 UI 卡片类型；旧日志缺省时由 UI 按工具名回退。 */
    readonly card?: CardType | undefined
    /** ⚠️ 未解析的原始 JSON 字符串，不是对象（D9：参数不可被改写） */
    readonly arguments: string
  }
  'request/header': {
    readonly header: EpochHeader
    readonly reason: RequestHeaderReason
    readonly tail?: string
    readonly projection?: RequestProjectionSnapshot
  }
  'request/context': RequestContext
  'request/retry': {
    readonly turn: number
    readonly step: number
    readonly attempt: number
    readonly maxAttempts: number
    readonly delayMs: number
    readonly code: string
  }
  /** 生命周期分界线：空载荷，靠位置表达含义（11 §7） */
  'session/end-seed': Record<string, never>
  /**
   * 会话来源（P8-01）：从外部 JSONL 导入时，宿主**先于**被导入事件追加。
   * 不进模型历史；回放页据此展示来源文件与内容哈希。
   */
  'session/imported': {
    readonly source: {
      readonly file: string
      readonly sha256: string
      readonly bytes: number
      readonly sourceSessionId: string
      readonly sourceCreatedAt: number
      readonly importedAt: number
    }
  }
  /** 待办整表快照，last-write-wins */
  'todo/write': { readonly todos: readonly TodoItem[]; readonly tests?: readonly string[] }
  /** 计划模式：整值替换；退出原因让“确认执行”和“取消”在回放中可区分。 */
  'plan/mode': {
    readonly active: boolean
    readonly reason?: 'entered' | 'confirmed' | 'cancelled' | undefined
  }
  /** 计划模式中的模型提交了一份结构化计划，等待用户批准。 */
  'plan/proposed': {
    readonly plan: PlanArtifact
  }
  /** 用户批准某一份计划；随后由宿主创建正常执行回合。 */
  'plan/approved': {
    readonly proposedSeq: number
  }
  /** 已批准计划发生实质变更；批准记录仍由 approval/* 事件保存。 */
  'plan/changed': {
    readonly previousProposedSeq: number
    readonly plan: PlanArtifact
    readonly reason: string
  }
  /** 当前会话工作区的信任结论；全局状态由宿主配置文件持久化。 */
  'workspace/trust': {
    readonly workspace: string
    readonly trusted: boolean
  }
  /**
   * 提了一个审批问题（12 §5.5）。
   *
   * **落盘**：审批是时间轴上的一等事实——中止后重新打开，用户要能看到
   * "当时问过什么、怎么答的"（21 §4 索引）。
   */
  'approval/asked': {
    readonly callId: string
    readonly action: ApprovalAction
    readonly basis: ApprovalBasis
    readonly impact: Impact
    readonly askedAt: number
  }
  'approval/decided': {
    readonly callId: string
    readonly result: ApprovalResult
    /**
     * 谁定的。
     *
     * `auto-denied` 与 `human` 必须能区分：前者是"没有应答者"，后者是"人点了拒绝"。
     * 混在一起会让事后复盘把"没人问"读成"用户拒绝了"（12 §5.5）。
     */
    readonly decidedBy: 'human' | 'auto-denied' | 'cancelled'
    readonly decidedAt: number
  }
  /** 当前动作没有系统级沙箱约束；必须保留，即使用户批准了此次动作。 */
  'sandbox/degraded': { readonly reason: string; readonly mechanism: string }
  /** 某次执行生成的原生约束配置，供回放解释当时的实际边界。 */
  'sandbox/profile': { readonly profile: string; readonly mode: string }
  /** 一次 web/命令联网审批的最终结果；域名 `*` 表示 shell 的整命令联网。 */
  'network/request': {
    readonly domain: string
    readonly decision: 'allowed' | 'denied'
    /** web 工具的完整请求地址；shell 整命令联网没有这一项。 */
    readonly url?: string
    /** 供回放解释的补充（如 rejected / sandbox-degraded）。 */
    readonly detail?: string
  }
  /** 文件服务实际写入时的依据。原文留在本机的检查点存储。 */
  'checkpoint/change': {
    readonly callId: string
    readonly path: string
    readonly before: string | null
    readonly after: string
  }
  /** 已闭合回合的文件检查点；快照内容独立保存，日志只保存可审计的索引。 */
  'checkpoint/created': {
    readonly checkpointId: string
    readonly turn: number
    readonly endSeq: number
    readonly files: number
    readonly partial: boolean
    readonly skipped?: readonly { readonly path: string; readonly reason: string }[] | undefined
  }
  /** 恢复文件检查点的事实；追加而非篡改此前的工具或文件事件。 */
  'checkpoint/restored': {
    readonly checkpointId: string
    readonly restoredPaths: readonly string[]
    readonly removedPaths: readonly string[]
    /** 没有备份、因此被刻意留在磁盘上的路径（尽力回退时出现） */
    readonly unrestoredPaths?: readonly string[] | undefined
  }
  /**
   * 编辑重发使用 surfaceOp 隐藏被撤回的消息，保留原始事件以供审计。
   *
   * 它**不是**表面事件——不进入模型历史，也不该被当成一条消息渲染。
   */
  'session/rewound': {
    readonly toSeq: number
    readonly discarded: number
    readonly restoredPaths: readonly string[]
    readonly removedPaths: readonly string[]
    readonly unrestoredPaths: readonly string[]
  }
  /** P6-05：预设的最终纯数据快照；重放可解释该会话采用了哪些来源与覆盖顺序。 */
  'preset/snapshot': {
    readonly sessionId: string
    readonly ids: readonly string[]
    readonly sources: readonly ('user' | 'workspace')[]
    readonly config: JsonValue
  }
  'compaction/start': { readonly compactionId: string; readonly trigger: 'manual' | 'threshold' | 'overflow' }
  'compaction/summary': {
    readonly compactionId: string
    readonly summary: string
    readonly sourceEventSeqs: readonly number[]
    readonly originalChars: number
    readonly summaryChars: number
    /**
     * 本次压缩吞掉了几个旧检查点（> 0 说明是「摘要的摘要」）。
     *
     * 只用于回放与排障：多轮压缩时能看出早期信息被压了几层，评估稀释程度。
     * 可选——老会话与不关心此事的调用方不需要写它。
     */
    readonly priorCheckpoints?: number
  }
  'compaction/end': { readonly compactionId: string; readonly outcome: 'completed' | 'abandoned' }
  /**
   * 撤销一次仍在当前表面上的压缩。原始事实从未删除，撤销只是用 `surfaceOp.restore`
   * 把摘要换回被它遮蔽的消息；后续仍可再次压缩。
   */
  'compaction/undo': {
    readonly compactionId: string
    readonly summarySeq: number
    readonly restoredSeqs: readonly number[]
  }
  /**
   * 用户对某一轮上下文的显式标记（last-write-wins）：
   * `pinned` 阻止压缩吞掉这一轮；`muted` 让这一轮不再进入模型请求（日志和界面仍保留）。
   */
  'context/turn-marker': {
    readonly targetSeq: number
    readonly muted?: boolean | undefined
    readonly pinned?: boolean | undefined
  }
  /** 大型工具结果已外置；原始 tool/result 仍保留在日志中。 */
  'spill/created': {
    readonly locator: string
    readonly sourceEventSeq: number
    readonly originalChars: number
    readonly storedBytes: number
  }
  /** 子代理的父会话审计事实；子会话仍保留自己的完整事件日志。 */
  'subagent/delegated': {
    readonly delegationId: string
    readonly childSessionId: string
    readonly task: string
    readonly depth: number
    readonly allowedToolIds: readonly string[]
    readonly profileId: string
  }
  'subagent/completed': {
    readonly delegationId: string
    readonly childSessionId: string
    readonly outcome: 'completed' | 'failed' | 'cancelled' | 'depth-denied'
    readonly result?: string | undefined
    readonly error?: string | undefined
    readonly depth?: number | undefined
    readonly task?: string | undefined
  }
  /**
   * 跨会话编排（26 §4.2）：Router 派发一个 worker。
   *
   * **写在 Router 会话**，因为它记录的是"调度事实"——Router 的日志因此是
   * 派发决策的唯一权威。worker 会话自己的 `FileHeader.parentSession` 指向 Router，
   * 但两者语义不同：subagent 是会话内实现细节（取消传播），worker 是独立任务
   * （取消隔离）。**不要复用 `subagent/*` 承载 worker**，见 26 §4.1。
   */
  'worker/dispatched': {
    readonly repairOnce?: boolean | undefined
    readonly checks?: readonly WorkerCheck[] | undefined
    readonly scope?: string | undefined
    readonly doneWhen?: string | undefined
    readonly taskId: string
    readonly workerSessionId: string
    readonly task: string
    readonly routerSessionId: string
    /** Router 的判断依据：为什么派这个、为什么拆 */
    readonly reason?: string | undefined
    readonly dispatchedAt: number
  }
  /**
   * worker 结束（26 §4.3）。写在 **Router 会话**。
   *
   * 与 `subagent/completed` 的关键区别：它不唤醒某个 turn、不阻塞任何人，
   * 而是排进 Router 的队列（可能让 Router 开新一轮）。
   */
  'worker/completed': {
    readonly acceptance?: WorkerAcceptance | undefined
    readonly taskId: string
    readonly workerSessionId: string
    readonly outcome: 'completed' | 'failed' | 'cancelled' | 'needs-input'
    readonly summary?: string | undefined
    /** 与 subagent 共用同一套结构化产物形状（P10-02） */
    readonly artifacts?:
      | {
          readonly changedPaths: readonly string[]
          readonly toolCalls: number
          readonly failedToolCalls: number
          readonly usage?: { readonly input?: number | undefined; readonly output?: number | undefined } | undefined
          readonly events: number
        }
      | undefined
    readonly error?: string | undefined
  }
  /**
   * Router 向 worker 追加了一条输入（26 §5.5）。
   *
   * **记在 Router 的日志里**，不是 worker 的：worker 那边那条输入本来就是
   * 一条 `user/message`。Router 侧必须有这条，否则只回放 Router 日志时
   * 无法解释"worker 为什么中途改了方向"。
   */
  'worker/notified': {
    readonly taskId: string
    readonly workerSessionId: string
    /** 追加的文本；模型可见的是 worker 会话里的那条 user/message，这里只为审计 */
    readonly text: string
    readonly reason?: string | undefined
  }
  /**
   * worker 会话已经创建（26 §4.2）。
   *
   * 为什么要有独立事件：侧栏的数据源是索引，而索引靠宿主监听会话变化来刷新。
   * worker 是编排 provider **在服务层**建的（不走任何 IPC handler），宿主不知道
   * 它诞生了——实测表现为"worker 跑完才出现在侧栏"。有了这条事件，宿主
   * 监听它并推送 `session.changed`，worker 建出来立刻可见。
   *
   * 落在 **Router** 的日志里：与 worker/dispatched 同处，回放时一段日志讲清全貌。
   */
  'worker/session-created': {
    readonly taskId: string
    readonly workerSessionId: string
  }
  /**
   * worker 主动回传（26 §5.6）。
   *
   * 与 `worker/completed` 的分工：这个表示"我还在做，但有事要说"，
   * `worker/completed` 表示"我做完了"。`kind: 'question'` 是**求助**，
   * 必须立刻让 Router 知道，不能等批处理窗口。
   */
  'worker/reported': {
    readonly taskId: string
    readonly workerSessionId: string
    readonly kind: 'progress' | 'question' | 'done'
    readonly summary: string
    readonly question?: string | undefined
    readonly needs?: readonly string[] | undefined
  }
  /**
   * 会话角色变更（26 §4.4）：只追加，不改历史。回放时按 seq 判定有效 role。
   *
   * role 是**核心概念**而不是某个接入层的私有状态：它决定工具可见性
   * （Router 无执行工具）、取消语义（subagent 传播 / worker 隔离）
   * 与模型路由（Router 可用轻模型）。所以类型定义在这里，各层共用。
   */
  'session/role': {
    readonly role: SessionRole
    readonly reason?: string | undefined
  }
  /**
   * 会话的 Agent 预设（docs/30 §6）。
   *
   * **创建时确定，之后不可变**：模式决定工具集（`creator` 多一个 `run_code`），
   * 中途切换会让同一会话里"工具时有时无"，模型会反复重试已消失的工具。
   *
   * 设置页里的「Agent 预设」只决定**新会话的默认值**，不是这个事件的替代。
   * 落盘是刻意的：重放时能解释这个会话当时用的是哪套工具。
   */
  'session/preset': {
    readonly preset: 'standard' | 'creator'
    /** 用户在新建时显式选的，还是按设置默认值来的 */
    readonly source: 'user' | 'default'
  }
  /**
   * 编排授权档位变更（26 §7.4）。
   *
   * 落盘是刻意的：`observe` 下"本来会派发什么"必须可回放，
   * 否则用户没法评估要不要切到 `auto`。
   */
  'orchestration/mode': {
    readonly mode: 'off' | 'observe' | 'auto'
    readonly reason?: string | undefined
  }
}

export type SessionEventType = keyof SessionEventMap

/** 表面操作（D5：压缩的唯一原语；不做删除） */
export type SurfaceOp =
  | 'append'
  | { readonly op: 'replace'; readonly start: number; readonly end: number }
  /**
   * 压缩撤销：把当前表面的第 `start` 项（摘要）换回 `eventSeqs` 对应的原始消息。
   * 与 replace 一样用**当前表面索引**定位，写入时校验，派生时纯函数重建。
   */
  | { readonly op: 'restore'; readonly start: number; readonly eventSeqs: readonly number[] }

/**
 * 事件信封（06 §2.1）。
 * seq = log.length（不变量 I2）；time 为 epoch ms（D18）；
 * ignorable 缺省即**不可跳过**——读到不认识的必需事件类型时拒绝重建会话（06 §2.1）。
 */
export interface SessionEventEnvelope<K extends SessionEventType = SessionEventType> {
  readonly type: K
  readonly seq: number
  readonly time: number
  readonly data: SessionEventMap[K]
  /** 仅表面事件携带 */
  readonly surfaceOp?: SurfaceOp
  /** 血缘：更早的 seq 列表（06 §6.2） */
  readonly sourceEventSeqs?: readonly number[]
  /** 压缩事务关联 id；只允许压缩摘要 replace 事件携带。 */
  readonly compactionId?: string
  /** 被该摘要完整遮蔽的原始表面事件 seq。 */
  readonly shadowedSeqs?: readonly number[]
  /** 向前兼容标记 */
  readonly ignorable?: true
}

/**
 * 日志中的事件。
 *
 * ⚠️ 这里**必须是按 K 分配的映射联合**（`{[P in K]: …}[K]`），不能直接写成
 * `SessionEventEnvelope<K>`：后者是**一个**对象类型，`type` 与 `data` 是彼此独立的
 * 属性，于是 `if (e.type === 'turn/start') e.data.turn` 窄化不了 `data`
 * （TS 会说「Property 'turn' does not exist on UserMessage | …」）。
 * 写成映射联合后 `type` 成为**判别式**，`switch (e.type)` / `e.type === x` 都能正确收窄。
 *
 * 因为 `SessionEventMap` 是开放接口（插件可声明合并新增事件），映射联合会**自动**
 * 把插件新增的事件纳入进来，不需要改这里——这也是 06 §2.2 想要的开放语义。
 */
export type SessionEvent<K extends SessionEventType = SessionEventType> = {
  [P in K]: SessionEventEnvelope<P>
}[K]

/** 追加事件时的输入（seq 由 session 模块分配，调用方不得传入） */
export type EventInput<K extends SessionEventType = SessionEventType> = Omit<
  SessionEventEnvelope<K>,
  'seq' | 'time'
> & {
  readonly time?: number
}

/** 追加后的完整事件（seq / time 已物化） */
export type AppendedEvent<K extends SessionEventType = SessionEventType> = SessionEventEnvelope<K>

/** 表面事件类型集合（06 §3.1：表面只包含这三类事件） */
export const SURFACE_EVENT_TYPES: readonly SessionEventType[] = [
  'user/message',
  'assistant/message',
  'tool/result',
]

export function isSurfaceEventType(type: string): type is 'user/message' | 'assistant/message' | 'tool/result' {
  return type === 'user/message' || type === 'assistant/message' || type === 'tool/result'
}
