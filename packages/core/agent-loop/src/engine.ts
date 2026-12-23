import type {
  AgentHandle,
  AgentStatus,
  CancelReason,
  InjectedContext,
  UserInput,
} from "@lcode/agent";
import type { Context } from "@lcode/context";
import type {} from "./attachments.ts";
import type {} from "@lcode/system-prompt";
import type { LlmAdapter, PreparedCall } from "@lcode/llm";
import { streamWithRetry } from "@lcode/llm";
import type { ModelSelection } from "@lcode/agent-default-model";
import type { RequestProjectionSnapshot, SessionRole, SessionService } from "@lcode/session";
import { deriveRequestItems, deriveResumePoint, isUserPrompt, mapRequestImages, missingRequestImage, requestImageKey } from "@lcode/session";
import { diagnoseLoop } from "./loop-diagnosis.ts";
import type {
  AssistantMessage,
  ContentBlock,
  ModelMessage,
  SessionEvent,
  TokenUsage,
  TurnEndReason,
} from "@lcode/session";
import type { ToolCall, ToolRegistry, ToolResult } from "@lcode/tools";
import { ERROR_CODES, LcodeErrorImpl, freezeLossless, isLcodeError } from "@lcode/util";
import {
  buildRequestBody,
  fingerprintOf,
  headerReason,
  snapshotTools,
  toolsFingerprintOf,
  withBody,
} from "./request.ts";

/**
 * 循环引擎 —— 全仓库唯一的具体循环的运行时（文档 20 §5.6、23 §14 批次③）。
 *
 * ## 不变量落点
 * - **I1**：每次请求的 `system` / `messages` 一律在请求构建那一刻从会话日志派生
 *   （`systemPrompt.assemble` + `session.deriveMessages()`），从不从内存数组拼装；
 *   最终请求体见 `request.ts` 的 `buildRequestBody`。
 * - **L3**：除"取消"外不吞任何异常——错误变成 `turn/end(error)` 并向发起方再抛。
 * - **I6**：本文件不出现针对具体能力的分支。压缩 / 上下文注入 / 策略替换全部走
 *   事件协作点（`agent/pre-step`、`agent/request`、`tools/pre-execute`），
 *   能力包订阅事件即可介入，循环本身不知道它们存在。
 *
 * ## 协作点（全部通过事件，不通过 if）
 * | 时机 | 机制 |
 * |---|---|
 * | 构建请求前 | `ctx.emit('agent/pre-step')` |
 * | 请求配置可用 | `ctx.waterfall('agent/request')`——处理器**原地替换 `args.call`** 后 `next()` |
 * | 请求发出前 | `request/header` 落盘（可重放审计点） |
 * | 流式片段到达 | `assistant/chunk` 落盘（session.onEvent 订阅者即 UI） |
 * | 工具调用前后 | 注册表的 `tools/pre-execute` / `tools/post-execute` |
 * | 轮结束 | `turn/end` |
 */

/** 一次请求的捕获记录（I1 测试的数据源） */
export interface CapturedRequest {
  readonly atSeq: number;
  readonly system: string;
  readonly messages: readonly unknown[];
}

export interface AgentLoopDeps {
  /** 宿主可在首步前安装回合策略。只在模型不再请求工具时决定是否需要下一步。 */
  readonly prepareTurn?: (input: {
    readonly sessionId: string;
    readonly role: SessionRole;
    readonly session: SessionService;
    readonly turn: number;
    readonly resumedFrom: number | undefined;
    readonly signal: AbortSignal;
  }) => Promise<{
    readonly beforeTool?: (call: ToolCall) => string | undefined;
    readonly stopBeforeStep: (step: number) => boolean;
    readonly requestNextStep: (step: number) => Promise<boolean>;
  } | undefined>;
  readonly ctx: Context;
  /** 会话查找（装配层提供；与 InMemoryAgentStore 同一约定） */
  readonly getSession: (sessionId: string) => SessionService;
  /**
   * 会话角色解析（docs/26 §4.4）。
   *
   * 由装配层注入而不是让引擎去查某个具体服务：角色是核心概念，但"角色存在哪里"
   * 属于装配决策（当前落在 `session/role` 事件里）。缺省一律按 `normal` 处理——
   * 这让既有调用方不用改，也不会因为查不到角色就把会话降级成 Router。
   */
  readonly roleOf?: (sessionId: string) => SessionRole;
}

/** 排队项：输入 + 完成通知（followup 的 Promise 在对应轮终态时落定） */
interface QueueItem {
  readonly id: string;
  input: UserInput;
  readonly settle: (err?: unknown) => void;
  /** 本轮 user/message 的 seq（轮开跑时由 runTurn 回填；排队中为 undefined） */
  userSeq?: number;
  /** 已暂停任务的续跑：保留原始用户消息，只创建一个新的执行回合。 */
  readonly resumedFrom?: number;
}

/** 入队回执（agents-api 据此补全为 docs/21 §2.0 的 EnqueueReceipt） */
export interface EnqueueResult {
  readonly accepted: true;
  /** 仅在本进程存活期间有效，用于编辑/移除尚未开始的消息。 */
  readonly queueId: string;
  /** 轮已同步开跑 = 本轮 user/message 的 seq；仍在排队 = 当前日志长度（单调标记） */
  readonly seq: number;
}

export interface QueuedInput {
  readonly queueId: string;
  readonly input: UserInput;
}

/** 插话模式：`soft` 在步边界交付；`interrupt` 打断当前步骤（工具/流式请求）后立即交付 */
export type SteerMode = 'soft' | 'interrupt';

/** 循环驱动的句柄：AgentHandle 行为 + 同步入队（agents.* API 的 followup 用） */
export type LoopHandle = AgentHandle & {
  readonly enqueue: (input: UserInput) => EnqueueResult;
  readonly resumeTurn: () => Promise<boolean>;
  /** 不含当前执行回合的待发送消息。 */
  readonly queued: () => readonly QueuedInput[];
  editQueued(queueId: string, input: UserInput): boolean;
  removeQueued(queueId: string): boolean;
  clearQueued(): number;
  /** 原子地把一条待发送消息转为当前回合的引导；`interrupt` 会先打断当前步骤。 */
  guideQueued(queueId: string, mode?: SteerMode): boolean;
  readonly steer: (input: UserInput, mode?: SteerMode) => Promise<void>;
};

/** 一次请求的结局：取消，或一条完整的 assistant 消息 */
type StreamOutcome =
  | { readonly kind: "cancelled" }
  | {
      readonly kind: "done";
      readonly message: AssistantMessage;
      readonly usage?: TokenUsage;
      readonly rawArgs: Map<string, string>;
    };

/** 每轮最多做几次"压缩后重试"，防止压缩空间不足时无限循环 */
const MAX_CONTEXT_RECOVERIES = 2;

/**
 * 插话打断的工具结果必须让模型看出“是用户叫停”，而不是环境故障——
 * 否则它会把中断当成报错，盲目重试或错误地放弃（与主流产品的中断语义对齐）。
 */
const INTERRUPTED_TOOL_TEXT = '工具调用已被用户插话打断。操作可能已经生效，请先核实结果，避免重复执行。';
const SKIPPED_TOOL_TEXT = '该工具调用因用户插话被跳过，未执行。如仍需要请重新调用；不要假设它已完成。';

export class TurnEngine {
  private readonly queue: QueueItem[] = [];
  private nextQueueId = 0;
  private readonly steerQueue: UserInput[] = [];
  private readonly injectQueue: InjectedContext[] = [];
  private drainRunning = false;
  private disposed = false;
  private pauseAfterCurrent = false;
  private controller: AbortController | null = null;
  /** 当前步骤的插话中断信号；`interrupt` 模式的 steer 会 abort 它 */
  private activeStepAbort: AbortController | null = null;
  /**
   * 触发自动终止的原因（停滞检测）。
   *
   * 与用户主动取消区分开：两者都走 `cancel()`，但用户需要知道这次是"我取消的"
   * 还是"系统认为卡住了"。写进 `turn/end` 的说明里。
   */
  private pendingHaltReason: string | null = null;
  /** 当前在跑的轮的收尾通知 */
  private inflight: Promise<TurnEndReason> | null = null;
  private cancellation: Promise<void> | null = null;
  private readonly idleWaiters: Array<() => void> = [];
  private _status: AgentStatus = "idle";

  constructor(
    private readonly deps: AgentLoopDeps,
    readonly inner: AgentHandle,
  ) {}

  get status(): AgentStatus {
    return this._status;
  }

  /** 循环驱动的 AgentHandle（身份来自注册表，行为来自本引擎） */
  get handle(): LoopHandle {
    const engine = this;
    return {
      id: this.inner.id,
      sessionId: this.inner.sessionId,
      get status(): AgentStatus {
        return engine.status;
      },
      followup: (input: UserInput) => engine.followup(input),
      steer: (input: UserInput, mode?: SteerMode) => engine.steer(input, mode),
      inject: (input: InjectedContext) => engine.inject(input),
      cancel: (reason: CancelReason) => engine.cancel(reason),
      dispose: () => engine.dispose(),
      enqueue: (input: UserInput) => engine.enqueue(input),
      resumeTurn: () => engine.resumeTurn(),
      queued: () => engine.queued(),
      editQueued: (queueId, input) => engine.editQueued(queueId, input),
      removeQueued: (queueId) => engine.removeQueued(queueId),
      clearQueued: () => engine.clearQueued(),
      guideQueued: (queueId, mode) => engine.guideQueued(queueId, mode),
    };
  }

  // ─────────── AgentHandle 行为 ───────────

  /** 追加一轮；返回的 Promise 在**这一轮终态**时落定（调用方可自由不等待） */
  async followup(input: UserInput): Promise<void> {
    this.assertInteractive();
    return new Promise<void>((resolve, reject) => {
      this.pushQueue(input, (err) =>
        err === undefined ? resolve() : reject(err),
      );
    });
  }

  /**
   * 同步入队（不等待轮终态）。agents.followup 的底层：
   * 若 agent 空闲，轮会在本次调用内同步开跑——user/message 立即落盘，
   * 回执 seq 就是它的 seq；若在忙，seq 是当前日志长度（单调标记，
   * 配合 watch 的「idle 且 seq ≥ 回执 seq」判据使用）。
   */
  enqueue(input: UserInput): EnqueueResult {
    this.assertInteractive();
    const item = this.pushQueue(input, () => {});
    const session = this.deps.getSession(this.inner.sessionId);
    return {
      accepted: true,
      queueId: item.id,
      ...(item.userSeq !== undefined
        ? { seq: item.userSeq }
        : { seq: session.length }),
    };
  }

  private pushQueue(
    input: UserInput,
    settle: (err?: unknown) => void,
  ): QueueItem {
    const item: QueueItem = { id: `q-${++this.nextQueueId}`, input, settle };
    this.queue.push(item);
    if (!this.drainRunning) {
      void this.drain();
    }
    return item;
  }

  queued(): readonly QueuedInput[] {
    const start = this.drainRunning ? 1 : 0;
    return this.queue.slice(start).map(({ id, input }) => ({ queueId: id, input }));
  }

  editQueued(queueId: string, input: UserInput): boolean {
    const item = this.findQueued(queueId);
    if (item === undefined) return false;
    item.input = input;
    return true;
  }

  removeQueued(queueId: string): boolean {
    const start = this.drainRunning ? 1 : 0;
    const index = this.queue.findIndex((item, offset) => offset >= start && item.id === queueId);
    if (index < 0) return false;
    const removed = this.queue.splice(index, 1)[0]!;
    removed.settle(this.cancelledError());
    return true;
  }

  clearQueued(): number {
    const start = this.drainRunning ? 1 : 0;
    const removed = this.queue.splice(start);
    for (const item of removed) item.settle(this.cancelledError());
    return removed.length;
  }

  guideQueued(queueId: string, mode: SteerMode = "soft"): boolean {
    if (!this.drainRunning) return false;
    const index = this.queue.findIndex((item, offset) => offset > 0 && item.id === queueId);
    if (index < 0) return false;
    const item = this.queue.splice(index, 1)[0]!;
    this.steerQueue.push(item.input);
    // 立即引导：先打断当前步骤（正在跑的工具 / 正在流式生成的请求），
    // 剩余工具会在本步内补成“未执行”结果，插话在全部结果落盘后交付。
    if (mode === "interrupt") this.activeStepAbort?.abort();
    item.settle();
    void this.deps.ctx.emit("agent/inbox", { agentId: this.inner.id, kind: "steer" });
    return true;
  }

  /**
   * 跑一次停滞判据，并按严重度采取动作。
   *
   * ## 三档递进（不是直接终止）
   *
   * `notice` → 只发事件（装配层写日志）。
   * `steer`  → 往队列里塞一条提醒，在**下一步边界**生效——模型看到后往往自己换策略。
   * `halt`   → 置取消原因，主循环在步边界退出。
   *
   * 中间那档是关键：直接终止的代价太大（误判会砍掉正常长任务），
   * 而提醒只是"多给一次机会"，既不中断也不放任。
   *
   * 判据只认**停滞**（重复调用 / 相同结果 / 连续失败），不认步数——
   * 大重构天然需要很多步，步数多不等于卡住。
   */
  private handleLoopDiagnosis(session: SessionService, turn: number, from: number): void {
    try {
      const diagnosis = diagnoseLoop(session.events({ from }));
      if (diagnosis === undefined) return;

      void this.deps.ctx.emit("agent/loop-suspected", {
        agentId: this.inner.id,
        sessionId: this.inner.sessionId,
        ...diagnosis,
        /* 判据算出的轮次可能与调度参数不同（步边界时序），以调度参数为准 */
        turn,
      });

      if (diagnosis.severity === "steer") {
        /*
         * 注入提醒。用 steer 队列而不是直接 append：它由主循环在**步边界**
         * 统一落盘，不会与正在进行的步产生交错写入。
         *
         * 文案刻意不命令式（"请换个方法"而不是"停止"）：这类提醒是提示，
         * 不是硬约束，模型可以判断自己其实没卡住而忽略它。
         */
        this.steerQueue.push({
          kind: "text",
          text:
            `[系统提醒] 你最近 ${diagnosis.count} 次操作出现了停滞（${diagnosis.detail}）。` +
            "如果当前方法没有推进任务，请换一种思路（例如换个工具、调整参数、或先读取更多上下文）；" +
            "如果这是有意的重复操作，可以忽略本提醒并继续。",
        });
      } else if (diagnosis.severity === "halt") {
        /*
         * 终止本轮：设取消原因，主循环在下一次步边界检查 signal 时退出。
         * 这是"暂停"而不是"失败"——会话状态完整保留，用户可以继续对话。
         */
        this.pendingHaltReason = `检测到停滞：${diagnosis.detail}`;
        void this.cancel("max-steps");
      }
    } catch {
      // 判据出错不影响执行
    }
  }

  private findQueued(queueId: string): QueueItem | undefined {
    const start = this.drainRunning ? 1 : 0;
    return this.queue.find((item, offset) => offset >= start && item.id === queueId);
  }

  /** 在当前轮的下一个步边界生效（插话）；`interrupt` 会先打断当前步骤 */
  async steer(input: UserInput, mode: SteerMode = "soft"): Promise<void> {
    this.assertInteractive();
    if (!this.drainRunning) {
      throw new LcodeErrorImpl({
        code: ERROR_CODES.EC_NOT_RUNNING,
        message: "agent 未在运行，无法插话",
        userMessage: "它现在没在干活，插话没地方放。",
        retryable: false,
      })
    }
    this.steerQueue.push(input);
    if (mode === "interrupt") this.activeStepAbort?.abort();
    await this.deps.ctx.emit("agent/inbox", {
      agentId: this.inner.id,
      kind: "steer",
    });
  }

  /** 不改对话可见内容，只入上下文（内容经装配变量进入下一次请求；来源落 request/context） */
  async inject(input: InjectedContext): Promise<void> {
    this.assertInteractive();
    this.injectQueue.push(input);
    await this.deps.ctx.emit("agent/inbox", {
      agentId: this.inner.id,
      kind: "inject",
    });
  }

  /**
   * 仅取消当前活动回合。
   *
   * 这对应桌面端的“暂停”：中断流、工具或审批等待，让 `runTurn` 以
   * `turn/end(cancelled)` 收尾，随后回到 idle。它绝不调用底层 agent 的
   * 永久 cancel，因此下一条用户消息仍可继续这个会话。
   */
  async cancel(reason: CancelReason): Promise<void> {
    void reason;
    if (this.cancellation !== null) return this.cancellation;
    if (this.inflight === null || this.controller === null) return;

    this.pauseAfterCurrent = true;
    this.controller.abort();
    const completion = this.waitForIdle();
    this.cancellation = completion;
    try {
      await completion;
    } finally {
      this.cancellation = null;
    }
  }

  /** 从持久化事件派生续跑点。重新打开应用后无需原进程中的 queue item。 */
  async resumeTurn(): Promise<boolean> {
    this.assertInteractive();
    if (this.drainRunning) return false;
    const events = this.deps.getSession(this.inner.sessionId).events();
    const point = deriveResumePoint(events);
    if (!point || !deriveRequestItems(events).some(item => isUserPrompt(item.message))) return false;
    this.queue.unshift({
      id: `q-${++this.nextQueueId}`, resumedFrom: point.turn, settle: () => {},
      input: { kind: "text", text: "继续执行" },
    });
    void this.drain();
    return true;
  }

  /** A4：销毁即回滚；之后不得再有该 agent 的事件 */
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.pauseAfterCurrent = true;
    this.controller?.abort();
    // 当前轮由 runTurn 收尾；尚未开始的输入没有会话事件，直接拒绝即可。
    const from = this.drainRunning ? 1 : 0;
    const pending = this.queue.splice(from);
    for (const item of pending) item.settle(this.cancelledError());
    if (this.drainRunning) await this.waitForIdle();
    await this.inner.dispose();
  }

  // ─────────── 排水与轮执行 ───────────

  private async drain(): Promise<void> {
    /* c8 ignore next 3 -- pushQueue only calls drain when it is not already running */
    if (this.drainRunning) return;
    this.drainRunning = true;
    try {
      while (this.queue.length > 0) {
        const item = this.queue[0];
        /* c8 ignore next 3 -- queue mutation is private and length > 0 guarantees an item */
        if (item === undefined) break;
        this.inflight = this.runTurn(item);
        const controller = this.controller;
        try {
          await this.inflight;
          item.settle();
        } catch (err) {
          // L3：错误向上传播给这一轮的发起方；后续排队输入一并失败（它们没机会跑了）
          //
          // 同时**打到控制台**：`agents.followup` 走的是 `enqueue`，而它的 settle 是空函数
          // （同步入队的语义就是"不等结果"），于是这个 err 在这里就断了线——
          // 界面上只剩一句 `turn/end {reason:'error'}` 和一片空白。
          // 没有这行日志，"模型配好了但发不出消息"根本无从查起（实测踩过）。
          console.error("[lcode] 本轮执行失败：", err);
          item.settle(err);
          const rest = this.queue.splice(1);
          /* c8 ignore next 3 -- the loop is defensive; normal failure has no pending tail */
          for (const waiting of rest) waiting.settle(err);
          break;
        } finally {
          this.inflight = null;
          if (this.controller === controller) this.controller = null;
          this.queue.shift();
          this.promoteUnconsumedSteers();
        }
        if (this.pauseAfterCurrent) {
          this.pauseAfterCurrent = false;
          break;
        }
      }
    } finally {
      this.drainRunning = false;
    }
    // idle 事件在 drain 完全收尾（drainRunning 已复位，可再接受 steer/followup）之后广播——
    // watch 侧看到 idle 即可安全认为「空闲且可交互」，不会撞上收尾竞态
    if (!this.disposed) {
      this._status = "idle";
      await this.emitStatus("idle");
    }
    this.resolveIdleWaiters();
  }

  private async runTurn(item: QueueItem): Promise<TurnEndReason> {
    const { input } = item;
    const session = this.deps.getSession(this.inner.sessionId);
    this.controller = new AbortController();
    const signal = this.controller.signal;

    const turn = nextTurnNumber(session.events());
    const turnStart = session.append({ type: "turn/start", data: { turn,
      ...(item.resumedFrom === undefined ? {} : { resumedFrom: item.resumedFrom }),
    } });
    /*
     * 本轮开始时刻（落到工具 scope 上）。
     *
     * 用途：判断"这个文件是不是本轮创建的"。`delete` 工具据此决定要不要
     * 在产物卡片里显示——本轮建了又删的探针文件属于净效果为零，不该打扰用户；
     * 删掉任务开始前就存在的文件是破坏性变更，必须可见。
     *
     * 取 `turn/start` 事件的 `time`（由 store 分配，与实际落盘时刻一致），
     * 不在这里另取 `Date.now()`——两者差几毫秒，会让"刚创建就删"的文件
     * 被判成旧文件。
     */
    const turnStartedAt = turnStart.time;
    if (item.resumedFrom === undefined) {
      const userMsg = session.append({
        type: "user/message",
        data: { role: "user", content: toMessageContent(input) },
      });
      item.userSeq = userMsg.seq;
    }
    this._status = "running";
    await this.emitStatus("running");

    let reason: TurnEndReason = "completed";
    let stepOpened = false;
    let recoveryAttempts = 0;
    let step = 0;

    try {
      // 模型选择在回合开始时冻结。设置页的切换只能影响下一次 turn/start，不能让
      // 正在执行、且可能经历多次工具步骤的同一回合前后混用两个模型。
      const selectedModel = this.deps.ctx.get("agentDefaultModel").get();
      if (selectedModel === undefined) {
        throw new LcodeErrorImpl({
          code: ERROR_CODES.EL_NO_MODEL_CONFIGURED,
          message: "没有可用的模型选择（agentDefaultModel 未配置）",
          userMessage: "还没有选择模型。请到「设置 → 模型」里选一个。",
          retryable: false,
        });
      }
      const initialSelection: ModelSelection = {
        provider: selectedModel.provider,
        model: selectedModel.model,
        ...(selectedModel.params === undefined ? {} : { params: { ...selectedModel.params } }),
      };
      // 模型路由必须发生在解析 Adapter 之前。结果在本回合开始即冻结，后续步骤不能
      // 因设置变化或临时降级混用另一家 Provider，保证 request/header 可重放。
      // `role` 一并交给路由：Router 会话可以用轻模型（docs/26 §3.2）。
      const sessionRole: SessionRole = this.deps.roleOf?.(this.inner.sessionId) ?? "normal";
      const policy = await this.deps.prepareTurn?.({
        sessionId: this.inner.sessionId, role: sessionRole, session, turn, resumedFrom: item.resumedFrom, signal,
      });
      const selectionArgs: {
        agentId: string;
        sessionId: string;
        turn: number;
        role: SessionRole;
        selection: ModelSelection;
      } = {
        agentId: this.inner.id,
        sessionId: this.inner.sessionId,
        turn,
        role: sessionRole,
        selection: initialSelection,
      };
      const routedSelection = await this.deps.ctx.waterfall<
        "agent/model-selection",
        { agentId: string; sessionId: string; turn: number; role: SessionRole; selection: ModelSelection },
        ModelSelection
      >(
        "agent/model-selection",
        selectionArgs,
        undefined,
        async () => selectionArgs.selection,
      );
      const turnSelection: ModelSelection = {
        provider: routedSelection.provider,
        model: routedSelection.model,
        ...(routedSelection.params === undefined ? {} : { params: { ...routedSelection.params } }),
      };

      for (;;) {
        /* c8 ignore next 4 -- cancellation is handled at the explicit await boundaries below */
        if (signal.aborted) {
          reason = "cancelled";
          break;
        }

        if (policy?.stopBeforeStep(step + 1)) break;
        // 协作点：构建请求前（压缩 / 上下文注入 / 守卫在此挂钩）
        await this.deps.ctx.emit("agent/pre-step", {
          agentId: this.inner.id,
          turn,
          nextStep: step + 1,
        });
        // 插话在步边界生效：入模型可见历史（表面事件）
        while (this.steerQueue.length > 0) {
          const s = this.steerQueue.shift();
          if (s !== undefined)
            session.append({
              type: "user/message",
              data: { role: "user", content: toMessageContent(s) },
            });
        }
        /* c8 ignore next 4 -- cancellation after pre-step is folded into the step boundary */
        if (signal.aborted) {
          reason = "cancelled";
          break;
        }

        step += 1;
        stepOpened = true;
        // 每步一个可被「立即引导」打断的子信号；整轮取消仍然只看 turn 级 signal
        const stepAbort = new AbortController();
        const stepSignal = AbortSignal.any([signal, stepAbort.signal]);
        this.activeStepAbort = stepAbort;
        session.append({ type: "step/start", data: { turn, step } });

        // ── 构建请求（I1：一切从日志派生） ──
        const injected = this.injectQueue.splice(0);
        const injectedVars: Record<string, string> = {};
        for (const [i, ctxItem] of injected.entries()) {
          injectedVars[`injected_${i}`] = ctxItem.content;
        }
        if (injected.length > 0) {
          session.append({
            type: "request/context",
            data: { sources: injected.map((c) => c.source) },
          });
        }

        /*
         * 构建请求 + 流式消费。失败时给恢复链一次机会（上下文溢出 → 压缩 → 重试）；
         * 重试必须重新 assemble / deriveMessages，因为压缩改的是**日志表面**。
         */
        let outcome: StreamOutcome;
        for (;;) {
          try {
            outcome = await this.executeRequest({
              session,
              turn,
              step,
              selection: turnSelection,
              continuation: item.resumedFrom !== undefined,
              injectedVars,
              // 技能指令只在本轮生效：本轮之前的 skill 块不再进入后续请求
              activeFromSeq: turnStart.seq,
              signal: stepSignal,
            });
            break;
          } catch (err) {
            if (recoveryAttempts >= MAX_CONTEXT_RECOVERIES) throw err;
            if (!(await this.tryRecoverRequest({ session, turn, step, error: err, signal }))) throw err;
            recoveryAttempts += 1;
            // 失败的那一步也要闭合，日志里才不会留下一个没有终点的 step
            if (stepOpened) {
              session.append({ type: "step/end", data: { turn, step } });
              stepOpened = false;
            }
            step += 1;
            stepOpened = true;
            session.append({ type: "step/start", data: { turn, step } });
          }
        }
        if (outcome.kind === "cancelled") {
          // 「立即引导」打断的是当前步骤，不是整轮：闭合本步，下一步边界交付插话
          if (!signal.aborted && stepAbort.signal.aborted) {
            if (stepOpened) {
              session.append({ type: "step/end", data: { turn, step } });
              stepOpened = false;
            }
            continue;
          }
          reason = "cancelled";
          break;
        }

        session.append({
          type: "assistant/message",
          data: {
            turn,
            step,
            message: outcome.message,
            ...(outcome.usage !== undefined ? { usage: outcome.usage } : {}),
          },
        });
        session.append({ type: "step/end", data: { turn, step } });
        stepOpened = false;

        // ── 工具执行（有 tool_use 才进入下一步） ──
        const toolUses = outcome.message.content.filter(
          (b): b is Extract<ContentBlock, { type: "tool_use" }> =>
            b.type === "tool_use",
        );
        if (toolUses.length === 0) {
          const again = await policy?.requestNextStep(step);
          if (signal.aborted) reason = "cancelled";
          else if (again) continue;
          break;
        }

        for (const [index, block] of toolUses.entries()) {
          const raw =
            outcome.rawArgs.get(block.id) ?? JSON.stringify(block.input);
          const call: ToolCall = {
            callId: block.id,
            name: block.name,
            arguments: raw,
          };
          const denial = policy?.beforeTool?.(call);
          const card = this.deps.ctx.get("tools").card?.(call.name);
          session.append({
            type: "tool/call",
            data: {
              turn,
              step,
              callId: call.callId,
              name: call.name,
              arguments: raw,
              ...(card === undefined ? {} : { card }),
            },
          });
          /*
           * 把**会话身份**交给工具执行（`scope`）。
           *
           * 工具需要它才能：① 把事件落到正确的会话（审批的两条事件是 per-session 的）、
           * ② 知道工作区根在哪（路径边界判定的输入）。少了它，审批就只能落到"某个
           * 全局通道"上，而那个通道没法回答"这是哪个会话在问"。
           */
          const result: ToolResult = denial ? {
            callId: call.callId, name: call.name, ok: false,
            error: { name: "LcodeError", code: ERROR_CODES.ET_ERROR },
            meta: { diagnostic: denial },
          } : await this.executeTool(call, stepSignal, {
            sessionId: this.inner.sessionId,
            agentId: this.inner.id,
            turnStartedAt, turn, step,
          });
          // 「立即引导」打断本步：被中止的工具结果标记“用户打断”（整轮取消不走这里）
          const interruptedNow = stepAbort.signal.aborted && !signal.aborted;
          const baseMeta = result.meta;
          const meta = interruptedNow && !result.ok
            ? {
                ...(typeof baseMeta === "object" && baseMeta !== null && !Array.isArray(baseMeta) ? baseMeta : {}),
                interruptedByUser: true,
              }
            : baseMeta;
          const toolResultEvent = session.append({
            type: "tool/result",
            data: {
              turn,
              step,
              message: {
                role: "user",
                toolCallId: call.callId,
                content: interruptedNow && !result.ok ? INTERRUPTED_TOOL_TEXT : toolResultContent(result),
                isError: !result.ok,
              },
              ...(result.error !== undefined ? { error: result.error } : {}),
              ...(meta !== undefined ? { meta } : {}),
            },
          });
          await this.deps.ctx.emit('agent/tool-result-appended', {
            agentId: this.inner.id,
            sessionId: this.inner.sessionId,
            session,
            sourceEventSeq: toolResultEvent.seq,
            tool: { callId: call.callId, name: call.name },
            message: toolResultEvent.data.message,
          });
          if (signal.aborted) reason = "cancelled";
          if (!interruptedNow && !signal.aborted) continue;
          /*
           * 剩余工具不再执行，但必须为每个 tool_use 补一条配对结果
           * （消息结构要求 tool_use 后紧跟全部 tool_result），插话才能安全交付。
           */
          for (const skipped of toolUses.slice(index + 1)) {
            const skippedRaw = outcome.rawArgs.get(skipped.id) ?? JSON.stringify(skipped.input);
            const skippedCard = this.deps.ctx.get("tools").card?.(skipped.name);
            session.append({
              type: "tool/call",
              data: {
                turn,
                step,
                callId: skipped.id,
                name: skipped.name,
                arguments: skippedRaw,
                ...(skippedCard === undefined ? {} : { card: skippedCard }),
              },
            });
            const skippedEvent = session.append({
              type: "tool/result",
              data: {
                turn,
                step,
                message: {
                  role: "user",
                  toolCallId: skipped.id,
                  content: SKIPPED_TOOL_TEXT,
                  isError: true,
                },
                error: { name: "LcodeError", code: ERROR_CODES.ET_ABORTED },
                meta: freezeLossless({ interruptedByUser: true, skipped: true }),
              },
            });
            await this.deps.ctx.emit('agent/tool-result-appended', {
              agentId: this.inner.id,
              sessionId: this.inner.sessionId,
              session,
              sourceEventSeq: skippedEvent.seq,
              tool: { callId: skipped.id, name: skipped.name },
              message: skippedEvent.data.message,
            });
          }
          break;
        }
        if (reason === "cancelled") break;
        // 停滞取决于刚落盘的工具结果。网络重试没有新结果，用户打断也不计作失败。
        if (!stepAbort.signal.aborted) this.handleLoopDiagnosis(session, turn, turnStart.seq);
      }
    } catch (err) {
      // L3：不吞。取消以外的异常 → 轮终态 error + 向发起方再抛
      if (!signal.aborted) {
        const end = session.append({ type: "turn/end", data: {
          turn, reason: "error",
          ...(isLcodeError(err) ? { errorCode: err.code, recoverable: err.retryable } : {}),
        } });
        await this.deps.ctx.emit('agent/turn-ended', {
          agentId: this.inner.id,
          sessionId: this.inner.sessionId,
          session,
          turn,
          reason: 'error',
          endSeq: end.seq,
        });
        stepOpened = false;
        this.activeStepAbort = null;
        throw err;
      }
      reason = "cancelled";
    }

    this.activeStepAbort = null;
    /*
     * 收尾写事件可能撞上"会话已关闭"。
     *
     * 场景：`dispose()` 先 abort 当前轮，然后调用方立刻 `sessions.close()`；
     * 而本函数的收尾要等 `runTurn` 的 promise 走到这里。此时
     * `getSession` 拿到的是**创建时的绑定**，其 `append` 会抛
     * ES-SESSION_NOT_FOUND。轮已经结束（用户看到的就是取消），
     * 因为写不进终态事件就让整个进程吃 unhandled rejection 是不划算的。
     */
    let endSeq: number | undefined;
    try {
      // 取消收尾：闭合打开的步，再闭合轮（带血缘，A2）
      if (stepOpened) session.append({ type: "step/end", data: { turn, step } });
      /*
       * 自动终止（停滞检测）要让人看得出原因：`reason` 仍是 `max-steps`，
       * 但把具体判据写进事件，否则用户只看到"被取消了"，不知道是系统判定卡住。
       */
      const haltNote = this.pendingHaltReason;
      this.pendingHaltReason = null;
      const end = reason === "cancelled"
        ? session.append({
          type: "turn/end",
          data: { turn, reason, ...(haltNote === null ? {} : { detail: haltNote }) },
          sourceEventSeqs: [turnStart.seq],
        })
        : session.append({ type: "turn/end", data: { turn, reason } });
      endSeq = end.seq;
    } catch (error) {
      // 会话已关闭：轮终态没地方写。这不是执行失败，不该再往上抛。
      // 会话已关闭：终态没地方写，静默（调用方拿不到 endSeq 会自行处理）
    }
    if (endSeq === undefined) return reason;
    await this.deps.ctx.emit('agent/turn-ended', {
      agentId: this.inner.id,
      sessionId: this.inner.sessionId,
      session,
      turn,
      reason,
      endSeq,
    });
    return reason;
  }

  /** 流式消费：逐 chunk 落盘 + 聚合；返回本步的最终消息（或取消标记） */
  /**
   * 构建并执行一次请求。重试路径复用同一份 `injectedVars`（注入只在本轮有效），
   * 但 system / messages 必须重新从日志派生——压缩改的是表面。
   */
  private async executeRequest(input: {
    session: SessionService;
    turn: number;
    step: number;
    selection: ModelSelection;
    continuation: boolean;
    injectedVars: Record<string, string>;
    /** 本轮 turn/start 的 seq；低于它的 skill 块视为历史技能，不再发送 */
    activeFromSeq: number;
    signal: AbortSignal;
  }): Promise<StreamOutcome> {
    // 步骤在组装请求前就被「立即引导」打断：直接按打断收尾，不去发一个注定被中止的请求
    if (input.signal.aborted) return { kind: "cancelled" };
    const adapter = this.requireAdapter(input.selection);
    const assembled = await this.deps.ctx.get("systemPrompt").assemble({
      sessionId: this.inner.sessionId,
      ...(Object.keys(input.injectedVars).length > 0
        ? { variables: input.injectedVars }
        : {}),
    });
    const system = assembled.system;
    // 屏蔽的轮次整轮丢弃；历史技能块剥离；附件引用在发出前解析成真实内容
    const events = input.session.events();
    const items = deriveRequestItems(events, { activeFromSeq: input.activeFromSeq });
    const { messages, missingImages } = await this.hydrateAttachments(items.map((item) => item.message));
    /*
     * 易变上下文（任务清单 / 本轮注入）**追加在消息末尾**，不改系统提示词。
     *
     * 为什么这样：提供方按**前缀**缓存。系统提示词一变，缓存就从第一个 token 起
     * 失效——后面整段对话历史每一步都要全价重算（实测：todo_write 一变，
     * 变化点落在 1051/1074，等于 98% 的位置）。把它挪到末尾，之前的历史仍命中。
     *
     * 独立成一条 user 消息而不是拼进最后一条：拼接会让那条消息内容随之下变，
     * 而消息本身也是缓存前缀的一部分。
     */
    const tail = [
      assembled.volatile,
      input.continuation ? "用户要求从上次中断处继续。根据已有工具结果核对进度，只做剩余工作。缺失或补记的结果无法证明操作未执行，先核实文件和外部状态。无法核实的写入、提交或发布须先询问用户，禁止直接重放。" : "",
    ].filter(Boolean).join("\n\n");
    if (tail !== '') {
      messages.push({ role: 'user', content: [{ type: 'text', text: tail }] });
    }

    const prepared = await adapter.prepareCall(toCallSelection(input.selection), {
      signal: input.signal,
    });
    // 协作点：请求配置可被替换（模型替换 / 降级）。处理器原地改 args.call 后 next()。
    const wf: { call: PreparedCall } = { call: prepared };
    const finalPrepared = await this.deps.ctx.waterfall<
      "agent/request",
      { call: PreparedCall },
      PreparedCall
    >("agent/request", wf, undefined, async () => wf.call);

    const header = {
      provider: finalPrepared.provider,
      model: finalPrepared.model,
      system,
      tools: snapshotTools(assembled.tools),
      systemFingerprint: fingerprintOf(system),
      toolsFingerprint: toolsFingerprintOf(assembled.tools),
    };
    input.session.append({
      type: "request/header",
      data: {
        header,
        reason: headerReason(events, header),
        projection: { throughSeq: events.at(-1)!.seq, activeFromSeq: input.activeFromSeq, missingImages },
        ...(tail ? { tail } : {}),
      },
    });

    return await this.consumeStream(
      adapter,
      withBody(
        finalPrepared,
        buildRequestBody(system, messages, assembled.tools),
      ),
      input.signal,
      input.session,
      input.turn,
      input.step,
    );
  }

  /**
   * 请求失败的恢复协作点。默认不恢复；只有处理器明确返回 `{ retry: true }`
   * （且已经推进了表面）才重试。恢复链自己抛错时保留原始错误。
   */
  private async tryRecoverRequest(input: {
    session: SessionService;
    turn: number;
    step: number;
    error: unknown;
    signal: AbortSignal;
  }): Promise<boolean> {
    if (input.signal.aborted) return false;
    try {
      const result = await this.deps.ctx.waterfall<
        "agent/request-error",
        {
          agentId: string;
          sessionId: string;
          session: SessionService;
          turn: number;
          step: number;
          error: unknown;
        },
        { readonly retry: boolean }
      >(
        "agent/request-error",
        {
          agentId: this.inner.id,
          sessionId: this.inner.sessionId,
          session: input.session,
          turn: input.turn,
          step: input.step,
          error: input.error,
        },
        undefined,
        async () => ({ retry: false }),
      );
      return result.retry === true;
    } catch {
      // 恢复失败不能掩盖原始错误（L3：取消之外不吞异常，但这里吞的是"恢复链自己"的错误）
      return false;
    }
  }

  private async consumeStream(
    adapter: LlmAdapter,
    call: PreparedCall,
    signal: AbortSignal,
    session: SessionService,
    turn: number,
    step: number,
  ): Promise<StreamOutcome> {
    let text = "";
    let usage: TokenUsage | undefined;
    let done: AssistantMessage | undefined;
    let doneUsage: TokenUsage | undefined;
    const argsByCall = new Map<string, { parts: string[] }>();

    try {
      const stream = streamWithRetry(adapter, call, signal, retry => {
        session.append({ type: "request/retry", data: { turn, step, ...retry } });
      });
      for await (const chunk of stream) {
        // 取消后到达的片段不再进入日志（轮已取消；到达即事实，但取消方不再需要它们）
        if (signal.aborted) break;
        session.append({
          type: "assistant/chunk",
          data: { turn, step, chunk },
        });
        switch (chunk.type) {
          case "text-delta":
            text += chunk.text;
            break;
          case "reasoning-delta":
            break; // 推理内容已随 chunk 入日志；不进正文
          case "tool-call-delta": {
            const acc = argsByCall.get(chunk.callId) ?? { parts: [] };
            acc.parts.push(chunk.argsDelta);
            argsByCall.set(chunk.callId, acc);
            break;
          }
          case "usage":
            usage = chunk.usage;
            break;
          case "done":
            done = chunk.message;
            doneUsage = chunk.usage;
            break;
        }
      }
    } catch (err) {
      // 适配器以异常响应中止（如 throwIfAborted）：与"静默停止"同一条收尾路径
      if (!signal.aborted) throw err;
    }

    if (signal.aborted && done === undefined) {
      // 打断：有可见内容则记 interrupted 的 assistant 消息（06 §4.1 的不对称：中断不算"到达成功"）
      if (text !== "") {
        session.append({
          type: "assistant/message",
          data: {
            turn,
            step,
            message: { role: "assistant", content: [{ type: "text", text }] },
            interrupted: true,
          },
        });
      }
      return { kind: "cancelled" };
    }

    if (done === undefined) {
      throw new LcodeErrorImpl({
        code: ERROR_CODES.EM_STREAM_PROTOCOL,
        message:
          "流结束但没有收到 done 块（StreamChunk 协议要求每个流以 done 收尾）",
        userMessage: "模型响应中断了。",
        retryable: true,
      });
    }

    const rawArgs = new Map<string, string>();
    for (const [callId, acc] of argsByCall)
      rawArgs.set(callId, acc.parts.join(""));
    return {
      kind: "done",
      message: done,
      ...(doneUsage !== undefined
        ? { usage: doneUsage }
        : usage !== undefined
          ? { usage }
          : {}),
      rawArgs,
    };
  }

  private async executeTool(
    call: ToolCall,
    signal: AbortSignal,
    scope: { readonly sessionId: string; readonly agentId: string; readonly turnStartedAt?: number; readonly turn: number; readonly step: number },
  ): Promise<ToolResult> {
    const tools: ToolRegistry = this.deps.ctx.get("tools");
    try {
      return await tools.execute(call, { signal, scope });
    } catch (err) {
      // 注册表契约：失败变 result 不上抛。这里的兜底只为保住 I3 配对（tool/call 必须有 result）。
      if (signal.aborted) {
        return {
          callId: call.callId,
          name: call.name,
          ok: false,
          error: { name: "LcodeError", code: ERROR_CODES.ET_ABORTED },
        };
      }
      return {
        callId: call.callId,
        name: call.name,
        ok: false,
        error: { name: "LcodeError", code: ERROR_CODES.ET_ERROR },
        meta: freezeLossless({
          diagnostic: err instanceof Error ? err.message : String(err),
        }),
      };
    }
  }

  private requireAdapter(selection: ModelSelection): LlmAdapter {
    const adapter = this.deps.ctx.get("llm").get(selection.provider);
    if (adapter === undefined) {
      throw new LcodeErrorImpl({
        code: ERROR_CODES.EL_NO_ADAPTER,
        message: `没有注册名为「${selection.provider}」的模型适配器`,
        userMessage: "这个模型供应商不可用。请到「设置 → 模型」换一个。",
        retryable: false,
      });
    }
    return adapter;
  }

  /**
   * 是否已被销毁。
   *
   * `ConcreteAgentLoop` 用它判断缓存里的引擎还能不能复用：销毁过的引擎
   * 再交给调用方，`followup` 会直接抛 `EC-NOT_RUNNING`（"agent 已销毁"）。
   * 典型场景：worker 收尾时释放了 agent（省内存），之后又对它追加输入。
   */
  get isDisposed(): boolean {
    return this.disposed;
  }

  private assertInteractive(): void {
    if (this.disposed) {
      throw new LcodeErrorImpl({
        code: ERROR_CODES.EC_NOT_RUNNING,
        message: "agent 已销毁",
        userMessage: "这个对话已经关闭了。",
        retryable: false,
      });
    }
  }

  private cancelledError(): LcodeErrorImpl {
    return new LcodeErrorImpl({
      code: ERROR_CODES.EC_NOT_RUNNING,
      message: "agent 已取消，排队输入未执行",
      userMessage: "它已经被停下了。",
      retryable: false,
    });
  }

  private waitForIdle(): Promise<void> {
    if (!this.drainRunning) return Promise.resolve();
    return new Promise<void>((resolve) => this.idleWaiters.push(resolve));
  }

  private resolveIdleWaiters(): void {
    const waiters = this.idleWaiters.splice(0);
    for (const resolve of waiters) resolve();
  }

  /**
   * 插话只能在下一次模型请求前安全地进入当前回合。若本轮已经结束（例如模型只输出
   * 一段最终文本、没有工具步骤），不能把消息悄悄留到将来某个无关回合；把它提升为
   * 队首的普通追问，既不打断已完成回复，也保证用户的引导必然可见。
   */
  private promoteUnconsumedSteers(): void {
    if (this.steerQueue.length === 0 || this.disposed) return;
    const deferred = this.steerQueue.splice(0).map((input): QueueItem => ({ id: `q-${++this.nextQueueId}`, input, settle: () => {} }));
    this.queue.unshift(...deferred);
  }

  private async emitStatus(status: AgentStatus): Promise<void> {
    await this.deps.ctx.emit("agent/status", {
      agentId: this.inner.id,
      status,
    });
  }

  /**
   * 附件引用只在请求边界解析；日志里永远是引用，导出和回放不搬运 base64。
   * 文件丢失时降级成一条可解释的文本，而不是让整个会话无法继续。
   */
  private async hydrateAttachments(messages: readonly ModelMessage[]): Promise<{
    messages: ModelMessage[];
    missingImages: RequestProjectionSnapshot["missingImages"];
  }> {
    const resolver = this.deps.ctx.has("attachments") ? this.deps.ctx.get("attachments") : undefined;
    const refs = new Map<string, Pick<Extract<ContentBlock, { type: "image-ref" }>, "hash" | "mediaType">>();
    for (const message of messages) {
      mapRequestImages(message, (ref) => {
        refs.set(requestImageKey(ref), { hash: ref.hash, mediaType: ref.mediaType });
        return ref;
      });
    }
    const images = new Map(await Promise.all([...refs].map(async ([key, ref]) =>
      [key, await resolver?.resolveImage(ref)] as const,
    )));
    return {
      missingImages: [...refs].filter(([key]) => images.get(key) === undefined).map(([, ref]) => ref),
      messages: messages.map(message => mapRequestImages(message, (ref) => {
        const data = images.get(requestImageKey(ref));
        return data === undefined ? missingRequestImage(ref) : { type: "image", mediaType: ref.mediaType, data };
      })),
    };
  }
}

function nextTurnNumber(events: readonly SessionEvent[]): number {
  let last = 0;
  for (const event of events) {
    if (event.type === "turn/start") last = event.data.turn;
  }
  return last + 1;
}

/** UserInput → user/message 的 content（两种形态同构落盘） */
function toMessageContent(input: UserInput): string | readonly ContentBlock[] {
  return input.kind === "text" ? input.text : input.content;
}

function toCallSelection(selection: ModelSelection): ModelSelection {
  return selection;
}

function toolResultContent(result: ToolResult): string {
  if (result.ok) {
    const value = result.value;
    return typeof value === "string" ? value : JSON.stringify(value);
  }
  const diagnostic = (result.meta as { diagnostic?: unknown } | undefined)
    ?.diagnostic;
  const detail = typeof diagnostic === "string" ? `：${diagnostic}` : "";
  return `工具执行失败（${result.error?.code ?? ERROR_CODES.ET_ERROR}）${detail}`;
}
