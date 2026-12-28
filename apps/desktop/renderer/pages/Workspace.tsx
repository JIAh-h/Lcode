import { StudioSlotView } from '../components/Studio.tsx'
import { BrowserPreview } from '../components/BrowserPreview.tsx'
import { FileTabs } from '../components/OutputPreview.tsx'
import { OpenFileContext, usePreviewDesk, previewMode, previewModes, type PreviewDesk } from '../store/previewDesk.ts'
import { Glyph } from '../components/WorkspaceArt.tsx'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import type { PlanArtifact, SessionEvent } from '@lcode/session'
import { deriveChatTodos, deriveTaskProgress, resumableEnd } from '@lcode/session'
import { ComposerBar, type ComposerSendInput } from '../components/ComposerBar.tsx'
import { ContextBar } from '../components/ContextBar.tsx'
import { CompactionDialog } from '../components/CompactionDialog.tsx'
import { PlanReviewDialog } from '../components/PlanReviewDialog.tsx'
import { SessionStream } from '../components/SessionStream.tsx'
import { TurnStatusBar } from '../components/TurnStatusBar.tsx'
import { OrchestrationBar } from '../components/OrchestrationBar.tsx'
import { FileTree, type FileMarker } from '../components/FileTree.tsx'
import { SessionActionsMenu } from '../components/SessionActionsMenu.tsx'
import { PanelSplitter, useResizablePanel } from '../components/PanelSplitter.tsx'
import { TaskPanel } from '../components/TaskPanel.tsx'
import { TaskDraftOptions, taskDraftGoal, taskDraftKind } from '../components/TaskDraftOptions.tsx'
import { TaskProgressCard, taskCanContinue } from '../components/TaskProgressCard.tsx'
import { toast } from '../components/toast.ts'
import { t } from '../i18n/index.ts'
import { agentBridge, notifySessionChanged, openSessionSnapshot, planBridge, sessionBridge, workspaceInfoBridge, workspaceTrustBridge, type GitDiffResult, type GitStatusFile, type QueuedMessage, type SessionContextUsage, type SessionMeta, type WorkspaceGitInfo, type WorkspaceGitStatus } from '../store/sessionBridge.ts'
import { agentPresetLabel, getAgentPreset } from '../store/agentPresetSync.ts'
import type { AgentPresetId } from '../store/agentPresetSync.ts'

type Tab = 'changes' | 'files' | 'tasks' | 'preview'

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null
}

/** IPC 只保留 message，错误码会在序列化时丢掉，所以按稳定文案判断 */
function isSessionGone(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err)
  return message.includes('ES-SESSION_NOT_FOUND') || message.includes('会话不存在或日志缺失')
}

function planActiveFrom(events: readonly SessionEvent[]): boolean {
  let active = false
  for (const event of events) {
    if (event.type === 'plan/mode') active = event.data.active
  }
  return active
}

function planReadyFrom(events: readonly SessionEvent[]): boolean {
  let active = false
  let ready = false
  for (const event of events) {
    if (event.type === 'plan/mode') {
      active = event.data.active
      if (active) ready = false
    }
    if (active && event.type === 'plan/proposed') ready = true
  }
  return active && ready
}

/** 当前计划模式下最新提交、尚未确认的计划。 */
function pendingPlanFrom(events: readonly SessionEvent[]): { readonly seq: number; readonly plan: PlanArtifact } | undefined {
  let active = false
  let latest: { readonly seq: number; readonly plan: PlanArtifact } | undefined
  for (const event of events) {
    if (event.type === 'plan/mode') {
      active = event.data.active
      if (active) latest = undefined
    } else if (active && event.type === 'plan/proposed') {
      latest = { seq: event.seq, plan: event.data.plan }
    }
  }
  return active ? latest : undefined
}

function workspaceTrustFrom(events: readonly SessionEvent[]): { readonly workspace: string; readonly trusted: boolean } | null {
  let current: { readonly workspace: string; readonly trusted: boolean } | null = null
  for (const event of events) {
    if (event.type === 'workspace/trust') current = event.data
  }
  return current
}

/** 主操作只由持久会话边界派生，避免流式 UI 本地状态卡在“运行中”。 */
function primaryActionFrom(events: readonly SessionEvent[]): 'send' | 'pause' | 'resume' {
  const boundary = events.findLast(event => event.type === 'turn/start' || event.type === 'turn/end' || event.type === 'session/rewound')
  if (boundary?.type === 'turn/start') return 'pause'
  if (resumableEnd(boundary)) return 'resume'
  return 'send'
}

function gitStatusLabel(file: GitStatusFile): string {
  switch (file.kind) {
    case 'untracked': return '?'
    case 'conflicted': return '!'
    case 'renamed': return 'R'
    case 'copied': return 'C'
    case 'added': return 'A'
    case 'deleted': return 'D'
    default: return 'M'
  }
}

function gitStateText(file: GitStatusFile): string {
  if (file.untracked) return t('未跟踪')
  if (file.conflicted) return t('冲突')
  if (file.staged && file.unstaged) return t('已暂存 + 未暂存')
  if (file.staged) return t('已暂存')
  return t('未暂存')
}

function GitDiffView({ result }: { readonly result: GitDiffResult }) {
  if (result.parts.length === 0) return <div className="gdiff"><div className="gdiff-note">{t('没有可显示的文本差异')}</div></div>
  return (
    <div className="gdiff">
      {result.parts.map((part, index) => (
        <div className="gdiff-part" key={`${part.staged}-${index}`}>
          {result.untracked ? (
            <div className="gdiff-parthead">{t('新文件')}</div>
          ) : result.parts.length > 1 ? (
            <div className="gdiff-parthead">{part.staged ? t('已暂存') : t('未暂存')}</div>
          ) : null}
          {part.binary ? (
            <div className="gdiff-note">{t('二进制文件，无法显示文本差异')}</div>
          ) : part.lines.length === 0 ? (
            <div className="gdiff-note">{t('没有可显示的文本差异')}</div>
          ) : (
            <div className="gdiff-body">
              {part.lines.map((line, lineIndex) => (
                line.kind === 'meta' ? (
                  <div className="gline meta" key={lineIndex}>{line.text}</div>
                ) : (
                  <div className={`gline ${line.kind}`} key={lineIndex}>
                    <span className="old">{line.oldLine ?? ''}</span>
                    <span className="new">{line.newLine ?? ''}</span>
                    <span className="mark">{line.kind === 'add' ? '+' : line.kind === 'delete' ? '-' : ' '}</span>
                    <span className="code">{line.text}</span>
                  </div>
                )
              ))}
              {part.truncated ? <div className="gdiff-note">{t('差异过大，已截断')}</div> : null}
            </div>
          )}
        </div>
      ))}
    </div>
  )
}

function GitFileRow({ workspace, file }: { readonly workspace: string; readonly file: GitStatusFile }) {
  const [open, setOpen] = useState(false)
  const [diff, setDiff] = useState<GitDiffResult | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const toggle = (): void => {
    const next = !open
    setOpen(next)
    if (!next || diff !== null || loading) return
    const bridge = workspaceInfoBridge()
    if (bridge === undefined) return
    setLoading(true)
    setError(null)
    void bridge.gitDiff({
      workspace,
      path: file.path,
      ...(file.oldPath === undefined ? {} : { oldPath: file.oldPath }),
      staged: file.staged,
      unstaged: file.unstaged,
      untracked: file.untracked,
    })
      .then(setDiff)
      .catch((cause: unknown) => setError(cause instanceof Error ? cause.message : t('读取文件差异失败')))
      .finally(() => setLoading(false))
  }

  return (
    <div className={'gitfile-wrap' + (open ? ' open' : '')}>
      <div
        className="gitfile"
        role="button"
        tabIndex={0}
        aria-expanded={open}
        onClick={toggle}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault()
            toggle()
          }
        }}
      >
        <span className={`gitbadge ${file.kind}`}>{gitStatusLabel(file)}</span>
        <span className="gitpath mono" title={file.oldPath === undefined ? file.path : `${file.oldPath} → ${file.path}`}>
          {file.oldPath === undefined ? file.path : `${file.oldPath} → ${file.path}`}
        </span>
        <span className="gitstate">{gitStateText(file)}</span>
        {file.additions === undefined && file.deletions === undefined ? null : (
          <span className="gitnums">
            <span className="add">+{file.additions ?? 0}</span>{' '}
            <span className="del">-{file.deletions ?? 0}</span>
          </span>
        )}
        <span className="gitchev" aria-hidden="true">{open ? '▾' : '▸'}</span>
      </div>
      {open ? (
        loading ? <div className="gdiff-note">{t('正在读取差异…')}</div>
          : error !== null ? <div className="gdiff-note gdiff-error">{error}</div>
            : diff !== null ? <GitDiffView result={diff} /> : null
      ) : null}
    </div>
  )
}

function RightPanel({
  desk,
  tab,
  setTab,
  workspace,
  sessionId,
  gitStatus,
  gitBusy,
  filesEpoch,
  onRefreshGit,
  width,
}: {
  readonly desk: PreviewDesk
  readonly tab: Tab
  readonly setTab: (tab: Tab) => void
  readonly workspace: string | null
  readonly sessionId: string
  readonly gitStatus: WorkspaceGitStatus | null
  readonly gitBusy: boolean
  readonly filesEpoch: number
  readonly onRefreshGit: () => void
  readonly width: number
}) {
  const markers = useMemo(() => {
    const map = new Map<string, FileMarker>()
    for (const file of gitStatus?.files ?? []) map.set(file.path, { kind: file.kind, label: gitStatusLabel(file) })
    return map
  }, [gitStatus])
  return (
    <aside className="right" style={{ width }}>
      <div className="rtabs">
        {desk.tabs.length > 0 && <button className="op-return" onClick={() => setTab('preview')} title={t('返回已打开的文件')}>
          <Glyph name="layers" size={14}/>{desk.tabs.length}
        </button>}
        <button className={tab === 'changes' ? 'on' : ''} onClick={() => setTab('changes')}>
          {t('变更')}
        </button>
        <button className={tab === 'files' ? 'on' : ''} onClick={() => setTab('files')}>
          {t('文件')}
        </button>
        <button className={tab === 'tasks' ? 'on' : ''} onClick={() => setTab('tasks')}>
          {t('任务')}
        </button>
        <button className="op-pick" title={t('打开文件')} onClick={() => void desk.pick()}><Glyph name="plus" size={15}/></button>
      </div>
      {tab === 'tasks' ? <TaskPanel sessionId={sessionId} /> : tab === 'changes' ? (
        <div className="rpanel">
          {/*
           * 事件投影区已移除（用户反馈：它只是 tool-result 的 JSON dump，
           * 没有可读价值；真正有用的是下面的 Git 工作区与 diff 查看）。
           */}
          <div className="rscope gitscope">
            <span className="chip">{t('Git 工作区')}</span>
            <span className="gitsummary">
              {gitStatus === null
                ? (workspace === null || workspace === '' ? t('未设置工作区') : t('正在读取 Git 状态…'))
                : !gitStatus.isRepo
                  ? t('不是 Git 仓库')
                  : gitStatus.total === 0
                    ? t('工作区没有未提交变更')
                    : t('{branch} · {n} 个未提交文件', { branch: gitStatus.branch ?? t('detached'), n: gitStatus.total })}
            </span>
            <button className="mini gitrefresh" disabled={gitBusy || workspace === null || workspace === ''} onClick={onRefreshGit}>
              {gitBusy ? t('刷新中…') : t('刷新')}
            </button>
          </div>
          {gitStatus !== null && gitStatus.isRepo && gitStatus.files.length > 0 ? (
            <div className="gitfiles">
              {gitStatus.files.map((file) => (
                <GitFileRow key={`${file.path}-${file.raw}`} workspace={workspace ?? ''} file={file} />
              ))}
              {gitStatus.truncated ? (
                <div className="gitmore">{t('只显示前 {shown} / 共 {total} 个文件', { shown: gitStatus.files.length, total: gitStatus.total })}</div>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : (
        <div className="rpanel">
          {workspace === null || workspace === '' ? (
            <div className="pickhint">{t('未设置工作区')}</div>
          ) : (
            <FileTree workspace={workspace} markers={markers} epoch={filesEpoch} />
          )}
        </div>
      )}
    </aside>
  )
}

export function WorkspacePage() {
  const { sessionId } = useParams()
  const navigate = useNavigate()
  /*
   * 右侧面板默认收起：它是查看器（变更/文件/任务），不是常驻布局。
   * 需要时点顶栏的 toggle 展开；宽度仍由 useResizablePanel 记忆。
   */
  const [panelOpen, setPanelOpen] = useState(false)
  const rightPanel = useResizablePanel({
    storageKey: 'lcode.layout.rightWidth',
    defaultWidth: 288,
    minWidth: 220,
    side: 'right',
    label: t('调整右侧栏宽度'),
    onCollapse: () => {
      setPanelOpen(false)
      toast(t('右侧面板已收起'))
    },
  })
  const [tab, setTab] = useState<Tab>('changes')
  const [text, setText] = useState('')
  const composerInput = useRef<HTMLTextAreaElement>(null)
  const [events, setEvents] = useState<readonly SessionEvent[]>([])
  const [meta, setMeta] = useState<SessionMeta | null>(null)
  /**
   * 编排会话的 Router 模型（docs/26 §3.2）。
   *
   * 只在 `meta.role === 'router'` 时取一次并传给输入区：这样界面上显示的
   * 就是 Router 真正在跑的模型，而不是"这次对话的默认模型"（worker 才用后者）。
   */
  const [orchestrationRouterModel, setOrchestrationRouterModel] = useState<
    { provider: string; model: string } | undefined
  >(undefined)
  const [queued, setQueued] = useState<readonly QueuedMessage[]>([])
  /** 会话是否处于"上翻离开底部"状态（「回到底部」按钮放进输入框上方的状态条） */
  const [jumpVisible, setJumpVisible] = useState(false)
  const jumpRef = useRef<(() => void) | null>(null)
  const [readOnlyConfirmedFor, setReadOnlyConfirmedFor] = useState<string | null>(null)
  /** 回退重发会就地截断日志：本页那份事件副本必须整体重读，否则右栏还挂着已撤回的变更 */
  const [reloadEpoch, setReloadEpoch] = useState(0)
  /** 输入框状态栏：上下文占用与 Git 信息 */
  const [usage, setUsage] = useState<SessionContextUsage | null>(null)
  const [gitInfo, setGitInfo] = useState<WorkspaceGitInfo | null>(null)
  const [gitStatus, setGitStatus] = useState<WorkspaceGitStatus | null>(null)
  const [gitBusy, setGitBusy] = useState(false)
  const [gitEpoch, setGitEpoch] = useState(0)
  const [usageEpoch, setUsageEpoch] = useState(0)
  const [compactOpen, setCompactOpen] = useState(false)
  const [contextOpenSignal, setContextOpenSignal] = useState(0)
  const [retrySignal, setRetrySignal] = useState(0)
  const [focus, setFocus] = useState(false)
  const filePanel = useResizablePanel({
    storageKey: 'lcode.layout.previewWidth', defaultWidth: Math.round((window.innerWidth - 250) * .54),
    minWidth: 390, maximum: .68, side: 'right', label: t('调整预览宽度'),
    onCollapse: () => setPanelOpen(false),
  })
  const desk = usePreviewDesk(sessionId ?? '', meta?.workspace ?? null, reloadEpoch,
    () => { setPanelOpen(true); setTab('preview') },
    () => { setPanelOpen(false); setTab('changes'); setFocus(false) },
    path => {
      setText(previous => previous + (previous ? ' ' : '') + t('请继续修改') + ' `' + path + '` ')
      setFocus(false)
      if ((composerInput.current?.closest('.wsrow')?.clientWidth ?? 0) < 850) setPanelOpen(false)
      requestAnimationFrame(() => composerInput.current?.focus())
    })
  const showingFile = panelOpen && tab === 'preview' && !!desk.selected
  const live = useRef({ desk })
  live.current = { desk }
  useEffect(() => {
    setPanelOpen(false)
    setFocus(false)
    setTab('changes')
  }, [sessionId, reloadEpoch])
  useEffect(() => {
    if (!showingFile) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && focus) setFocus(false)
      if (e.key.toLowerCase() === 'w' && (e.ctrlKey || e.metaKey) && live.current.desk.selected) {
        e.preventDefault()
        live.current.desk.close(live.current.desk.selected)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [showingFile, focus])

  useEffect(() => {
    setMeta(null)
    setEvents([])
    setUsage(null)
  }, [sessionId])

  useEffect(() => {
    if (sessionId === undefined) return
    const api = sessionBridge()
    if (api === undefined) return
    let alive = true
    let ready = false
    const buffered: SessionEvent[] = []
    let foreground: { seq: number; prompt: string } | undefined
    let lastSeq = -1
    let allowOutputs = false
    const trackTurn = (event: SessionEvent) => {
      if (event.type === 'turn/start' || event.type === 'turn/end') foreground = undefined
      if (event.type === 'user/message') {
        const { content } = event.data
        foreground = { seq: event.seq, prompt: typeof content === 'string' ? content : content.map(c => c.type === 'text' ? c.text : '').join(' ') }
      }
    }
    const acceptLive = (event: SessionEvent) => {
      if (event.seq <= lastSeq) return
      lastSeq = event.seq
      trackTurn(event)
      if (allowOutputs && foreground && event.type === 'tool/result') {
        live.current.desk.onWrite(event, foreground.seq, foreground.prompt)
      }
    }
    const stop = api.onEvent((payload) => {
      const item = record(payload)
      if (!alive || item?.['session_id'] !== sessionId || !record(item['event'])) return
      const event = item['event'] as SessionEvent
      if (ready) acceptLive(event)
      if (!ready) buffered.push(event)
      else setEvents((prev) => (prev.some((current) => current.seq === event.seq) ? prev : [...prev, event]))
      // 轮结束 / 压缩事务 / 屏蔽标记都会改变下一次请求的表面：刷新状态栏
      if (event.type === 'turn/end' || event.type === 'compaction/end' || event.type === 'compaction/undo' || event.type === 'context/turn-marker') {
        setUsageEpoch((n) => n + 1)
      }
      /*
       * **每一步**都刷新用量（docs/09 §3）。
       *
       * `assistant/message` 带 `usage`，而且每一步产出一条——只在 `turn/end`
       * 刷会让长任务（几十上百步）在整个过程中显示的是**上一轮**的数字，
       * 用户以为是 bug（实测：83 步执行期间用量一直不动，结束瞬间才跳）。
       *
       * 代价是每步多一次 IPC 拉取；但用量本来就从事件日志派生，不额外读盘，
       * 而"看着数字涨"对判断缓存是否生效很关键——这是全局最贵的成本指标。
       */
      if (event.type === 'assistant/message') setUsageEpoch((n) => n + 1)
      if (event.type === 'turn/end') setGitEpoch((n) => n + 1)
      if (event.type === 'tool/result') {
        const meta = record(record(event.data)?.['meta'])
        if (meta?.['card'] === 'diff') setGitEpoch((n) => n + 1)
      }
    })
    void openSessionSnapshot(api, sessionId)
      .then((opened) => {
        if (!alive) return
        setMeta(opened.meta)
        if (opened.meta.deleted_at !== null) {
          // 归档（软删）的会话不属于工作台：切到同工作区的活跃会话；
          // 一个都没有就打开该工作区的新建会话页。否则继续发送会写进一个侧栏看不到的会话。
          void (async () => {
            const bridge = sessionBridge()
            try {
              if (bridge !== undefined) {
                const workspace = opened.meta.workspace
                const siblings = await bridge.list({
                  ...(workspace === null || workspace === '' ? {} : { workspace }),
                  limit: 50,
                })
                const next = siblings.items.find(
                  (item) => item.session_id !== sessionId && item.deleted_at === null,
                )
                if (next !== undefined) {
                  toast(t('该会话已归档，已切换到同工作区的其他会话'))
                  navigate(`/sessions/${next.session_id}`, { replace: true })
                  return
                }
              }
            } catch {
              // 列表拿不到就回落到新建会话页
            }
            toast(t('该会话已归档，已为你打开该工作区的新会话'))
            const workspace = opened.meta.workspace
            navigate('/', {
              replace: true,
              ...(workspace === null || workspace === '' ? {} : { state: { cwd: workspace } }),
            })
          })()
          return
        }
        const merged = [...opened.events, ...buffered].sort((a, b) => a.seq - b.seq)
        allowOutputs = (opened.meta.role ?? 'normal') === 'normal'
        // Home sends the first prompt before navigating here. Recover only its
        // open turn, never treat historical file writes as live output.
        const boundary = opened.events.findLast(event =>
          event.type === 'turn/start' || event.type === 'turn/end' || event.type === 'user/message')
        if (boundary) trackTurn(boundary)
        lastSeq = opened.events.at(-1)?.seq ?? -1
        for (const event of buffered) acceptLive(event)
        setEvents(merged.filter((event, index) => index === 0 || event.seq !== merged[index - 1]!.seq))
        ready = true
      })
      .catch((err: unknown) => {
        if (!alive) return
        if (isSessionGone(err)) {
          // 路由可能指向刚被永久归档（或从别处删除）的会话：回首页，不留一个死页面
          navigate('/', { replace: true })
          toast(t('这个会话已不存在，可能已被永久归档'))
          return
        }
        // 其他读取错误由消息流统一展示，支持原位重新加载。
      })
    return () => {
      alive = false
      stop()
    }
  }, [sessionId, reloadEpoch])

  /** 最近一次 todo_write 的整表快照（last-write-wins）：输入框上方的任务清单条 */
  const todos = useMemo(() => deriveChatTodos(events), [events])
  const planActive = useMemo(() => planActiveFrom(events), [events])
  const planReady = useMemo(() => planReadyFrom(events), [events])
  const pendingPlan = useMemo(() => pendingPlanFrom(events), [events])
  const workspaceTrust = useMemo(() => workspaceTrustFrom(events), [events])
  const composerAction = useMemo(() => primaryActionFrom(events), [events])
  const agentRunning = composerAction === 'pause'
  const taskEnabled = sessionId !== undefined && meta?.session_id === sessionId &&
    meta.deleted_at === null && (meta.role === undefined || meta.role === 'normal')
  const task = useMemo(() => taskEnabled ? deriveTaskProgress(events) : undefined, [events, taskEnabled])
  const draftKind = taskEnabled ? taskDraftKind(text) : undefined
  const startBlocked = draftKind === 'start' && taskDraftGoal(text) === ''
  const continueBlocked = draftKind === 'continue' && !taskCanContinue(task)

  /*
   * 计划提交后自动弹确认框。
   *
   * 时机选在**本轮结束后**：submit_plan 是工具调用，先落 plan/proposed；
   * 若立刻弹窗，用户会在模型还在收尾时被打断。关掉后同一份计划不再自动重弹，
   * 状态 chip 里仍保留「开始执行」。
   */
  const [reviewPlanSeq, setReviewPlanSeq] = useState<number | null>(null)
  const dismissedPlanSeq = useRef<number | null>(null)
  const [agentPreset, setAgentPreset] = useState<AgentPresetId | null>(null)
  /*
   * 顶部模式标签显示**这个会话创建时用的预设**，不是设置的全局默认值。
   *
   * `session/preset` 在创建会话时就写进日志了（`{preset, source}`，source 区分
   * "用户选的"还是"按默认值来的"），注释还写明它是为了重放时能解释当时的工具集。
   * 之前这里直接调 `getAgentPreset()` 读全局设置，于是用创造模式建的会话
   * 也显示"标准模式"——与它实际在跑的工具集不符（实测踩过）。
   *
   * 优先用日志里的事实；只有老会话（迁移前没有这条事件）才回落到全局默认。
   */
  useEffect(() => {
    let found: AgentPresetId | null = null
    for (const event of events) {
      if (event.type !== 'session/preset') continue
      found = event.data.preset as AgentPresetId
    }
    if (found !== null) {
      setAgentPreset(found)
      return
    }
    void getAgentPreset()
      .then((state) => setAgentPreset(state?.preset ?? null))
      .catch(() => setAgentPreset(null))
  }, [sessionId, events])
  /* Router 会话：把设置里的编排模型读出来，让输入区显示"实际在用的模型" */
  useEffect(() => {
    if (meta?.role !== 'router') {
      setOrchestrationRouterModel(undefined)
      return
    }
    const orch = (globalThis as unknown as {
      lcode?: { orchestration?: { get(): Promise<unknown> } }
    }).lcode?.orchestration
    if (orch === undefined) return
    void orch
      .get()
      .then((value) => {
        const stored = value as { routerModel?: { provider?: string; model?: string } | null } | null
        const model = stored?.routerModel
        setOrchestrationRouterModel(
          model !== null && model !== undefined && typeof model.provider === 'string' && typeof model.model === 'string'
            ? { provider: model.provider, model: model.model }
            : undefined,
        )
      })
      .catch(() => setOrchestrationRouterModel(undefined))
  }, [meta?.role, sessionId])
  useEffect(() => {
    dismissedPlanSeq.current = null
    setReviewPlanSeq(null)
  }, [sessionId])
  useEffect(() => {
    if (!planActive || pendingPlan === undefined) {
      setReviewPlanSeq(null)
      return
    }
    if (agentRunning) return
    if (pendingPlan.seq === dismissedPlanSeq.current) return
    setReviewPlanSeq(pendingPlan.seq)
  }, [planActive, pendingPlan, agentRunning])

  // 状态栏：上下文占用。轮结束、压缩结束、发送成功后各刷新一次（不逐 chunk 轮询）。
  useEffect(() => {
    if (sessionId === undefined) return
    const api = sessionBridge()
    if (api === undefined) return
    let alive = true
    void api
      .contextUsage(sessionId)
      .then((next) => {
        if (alive) setUsage(next)
      })
      .catch(() => undefined)
    return () => {
      alive = false
    }
  }, [sessionId, usageEpoch, composerAction, reloadEpoch])

  useEffect(() => {
    const workspace = meta?.workspace
    if (workspace === null || workspace === undefined || workspace === '') {
      setGitInfo(null)
      setGitStatus(null)
      return
    }
    const bridge = workspaceInfoBridge()
    if (bridge === undefined) return
    let alive = true
    void bridge
      .gitInfo(workspace)
      .then((info) => {
        if (alive) setGitInfo(info)
      })
      .catch(() => undefined)
    return () => {
      alive = false
    }
  }, [meta?.workspace, reloadEpoch])

  const refreshGitStatus = useCallback((manual = false): void => {
    const workspace = meta?.workspace
    const bridge = workspaceInfoBridge()
    if (workspace === null || workspace === undefined || workspace === '' || bridge === undefined) {
      setGitStatus(null)
      return
    }
    setGitBusy(true)
    void bridge.gitStatus(workspace)
      .then((status) => {
        setGitStatus(status)
        setGitInfo({ isRepo: status.isRepo, branch: status.branch, mode: status.mode })
      })
      .catch((error: unknown) => {
        if (manual) toast(error instanceof Error ? error.message : t('读取 Git 状态失败'))
      })
      .finally(() => setGitBusy(false))
  }, [meta?.workspace])

  useEffect(() => {
    if (meta?.workspace === null || meta?.workspace === undefined || meta?.workspace === '') {
      setGitStatus(null)
      return
    }
    refreshGitStatus(false)
  }, [meta?.workspace, reloadEpoch, gitEpoch, refreshGitStatus])

  useEffect(() => {
    const refresh = (): void => { refreshGitStatus(false) }
    window.addEventListener('focus', refresh)
    return () => window.removeEventListener('focus', refresh)
  }, [refreshGitStatus])

  useEffect(() => {
    if (!panelOpen || tab !== 'changes') return
    const timer = setInterval(() => refreshGitStatus(false), 8_000)
    return () => clearInterval(timer)
  }, [panelOpen, tab, refreshGitStatus])

  const refreshQueue = (): void => {
    if (sessionId === undefined) return
    const api = agentBridge()
    if (api === undefined) return
    void api.queue.list({ session_id: sessionId }).then(({ items }) => setQueued(items)).catch(() => setQueued([]))
  }

  useEffect(() => {
    refreshQueue()
  // 队列不是持久事件；只在轮边界刷新，避免每个流式 chunk 都触发 IPC。
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId, agentRunning, events.filter((event) => event.type === 'turn/start' || event.type === 'turn/end').map((event) => event.seq).join(',')])
  const send = ({ attachments, skills, images }: ComposerSendInput) => {
    const value = text.trim()
    if ((value === '' && images.length === 0 && attachments.length === 0) || sessionId === undefined) return
    if (meta?.deleted_at !== null && meta?.deleted_at !== undefined) {
      toast(t('该会话已归档，无法发送'))
      return
    }
    const api = agentBridge()
    if (api === undefined) {
      toast(t('当前环境没有主进程桥，无法发送'))
      return
    }
    setText('')
    void api
      .send({
        session_id: sessionId,
        text: value,
        ...(attachments.length === 0 ? {} : { attachments }),
        ...(skills.length === 0 ? {} : { skills }),
        ...(images.length === 0 ? {} : { images }),
      })
      .then(() => {
        refreshQueue()
        notifySessionChanged()
        setUsageEpoch((n) => n + 1)
      })
      .catch((err: unknown) => {
        toast(err instanceof Error ? err.message : t('发送失败'))
      })
  }

  const runPrimaryAction = (): void => {
    if (sessionId === undefined) return
    const api = agentBridge()
    if (api === undefined) {
      toast(t('当前环境没有主进程桥，无法发送'))
      return
    }
    if (composerAction === 'pause') {
      void api.cancel(sessionId).catch((err: unknown) => {
        toast(err instanceof Error ? err.message : t('暂停失败'))
      })
      return
    }
    if (composerAction === 'resume') {
      void api
        .resume(sessionId)
        .then((result) => {
          const record = result as { resumed?: boolean }
          if (record?.resumed === false) {
            toast(t('当前没有可继续的任务，请检查会话状态。'))
          }
          notifySessionChanged()
        })
        .catch((err: unknown) => {
          toast(err instanceof Error ? err.message : t('继续失败'))
        })
    }
  }

  const focusTaskDraft = (prefix: '/task ' | '/continue-task '): void => {
    if (text.trim() !== '' && draftKind !== taskDraftKind(prefix)) return
    if (text.trim() === '') setText(prefix)
    const input = composerInput.current
    if (input === null) return
    input.focus()
    requestAnimationFrame(() => {
      if (composerInput.current === input && document.activeElement === input) {
        input.setSelectionRange(input.value.length, input.value.length)
      }
    })
  }

  const planAction = (): void => {
    if (sessionId === undefined) return
    const api = planBridge()
    if (api === undefined) {
      toast(t('当前环境没有主进程桥，无法切换计划模式'))
      return
    }
    const wasActive = planActive
    const action = wasActive ? api.confirm({ session_id: sessionId }) : api.enter({ session_id: sessionId })
    void action.then(() => {
      if (wasActive) toast(t('计划已确认，开始执行'))
      else toast(t('已进入计划模式：只读探索，确认计划后才会改动'))
      notifySessionChanged()
    }).catch((err: unknown) => {
      toast(err instanceof Error ? err.message : t('切换计划模式失败'))
    })
  }

  const cancelPlan = (): void => {
    if (sessionId === undefined) return
    const api = planBridge()
    if (api === undefined) {
      toast(t('当前环境没有主进程桥，无法切换计划模式'))
      return
    }
    void api.cancel({ session_id: sessionId }).then(() => {
      toast(t('已退出计划模式'))
      notifySessionChanged()
    }).catch((err: unknown) => {
      toast(err instanceof Error ? err.message : t('切换计划模式失败'))
    })
  }

  const reviewPlan = pendingPlan !== undefined && reviewPlanSeq === pendingPlan.seq ? pendingPlan : undefined
  const laterPlan = (): void => {
    if (reviewPlan !== undefined) dismissedPlanSeq.current = reviewPlan.seq
    setReviewPlanSeq(null)
  }
  const confirmPlan = (): void => {
    if (reviewPlan !== undefined) dismissedPlanSeq.current = reviewPlan.seq
    setReviewPlanSeq(null)
    planAction()
  }

  const guideQueued = (queueId: string, mode: 'soft' | 'interrupt' = 'soft'): void => {
    if (sessionId === undefined) return
    const api = agentBridge()
    if (api === undefined) {
      toast(t('当前环境没有主进程桥，无法引导任务'))
      return
    }
    void api.queue.guide({ session_id: sessionId, queue_id: queueId, mode }).then(({ guided }) => {
      if (guided) toast(mode === 'interrupt' ? t('已打断当前步骤，消息立即生效') : t('已加入当前任务，将在下一步生效'))
      else toast(t('该消息已开始处理，无法再转为引导'))
      refreshQueue()
      notifySessionChanged()
    }).catch((err: unknown) => {
      toast(err instanceof Error ? err.message : t('引导失败'))
    })
  }

  const editQueued = (queueId: string, value: string): void => {
    if (sessionId === undefined) return
    const api = agentBridge()
    if (api === undefined) return
    void api.queue.edit({ session_id: sessionId, queue_id: queueId, text: value }).then(({ updated }) => {
      if (!updated) toast(t('该消息已开始处理，无法编辑'))
      refreshQueue()
    }).catch((err: unknown) => toast(err instanceof Error ? err.message : t('编辑失败')))
  }

  const removeQueued = (queueId: string): void => {
    if (sessionId === undefined) return
    const api = agentBridge()
    if (api === undefined) return
    void api.queue.remove({ session_id: sessionId, queue_id: queueId }).then(() => refreshQueue()).catch((err: unknown) => {
      toast(err instanceof Error ? err.message : t('移除失败'))
    })
  }

  const clearQueued = (): void => {
    if (sessionId === undefined) return
    const api = agentBridge()
    if (api === undefined) return
    void api.queue.clear({ session_id: sessionId }).then(({ removed }) => {
      if (removed > 0) toast(t('已关闭待发送队列'))
      refreshQueue()
    }).catch((err: unknown) => toast(err instanceof Error ? err.message : t('关闭队列失败')))
  }

  const trustWorkspace = (): void => {
    if (sessionId === undefined || workspaceTrust === null) return
    const api = workspaceTrustBridge()
    if (api === undefined) {
      toast(t('当前环境没有主进程桥，无法更新工作区信任'))
      return
    }
    void api.set({ workspace: workspaceTrust.workspace, trusted: true, session_id: sessionId }).then(() => {
      setReadOnlyConfirmedFor(sessionId)
      toast(t('已信任此文件夹'))
    }).catch((err: unknown) => toast(err instanceof Error ? err.message : t('更新工作区信任失败')))
  }

  if (sessionId === undefined) return null
  const workspaceLabel =
    meta?.workspace === null || meta?.workspace === undefined || meta.workspace === ''
      ? t('未设置工作区')
      : (meta.workspace.split(/[\\/]/).filter(Boolean).pop() ?? meta.workspace)
  const shouldConfirmTrust = workspaceTrust !== null && !workspaceTrust.trusted && readOnlyConfirmedFor !== sessionId
  return (
    <OpenFileContext.Provider value={desk.open}>
    <div className="workspace">
      <div className="wstitlebar">
        <span className="wscumb">
          <span>{workspaceLabel}</span><span className="crumb-sep">/</span><strong>{meta?.title || t('未命名会话')}</strong>
        </span>
        <span className="wstitleactions">
          <SessionActionsMenu
            session={{ session_id: sessionId, title: meta?.title ?? '' }}
            buttonClass="wstitleact"
            onRenamed={(title) => setMeta((prev) => (prev === null ? prev : { ...prev, title }))}
            onRemoved={() => navigate('/')}
          />
          {agentPreset === null ? null : (
            <span className="wspreset" title={t('Agent 预设（设置 → Agent 预设）')}>{agentPresetLabel(agentPreset)}</span>
          )}
        </span>
        <span className="wsp" />
        {!showingFile && desk.tabs.length > 0 &&
          <button className="op-count" title={t('返回已打开的文件')} onClick={() => {setTab('preview');setPanelOpen(true)}}>
            <Glyph name="layers" size={14}/>{desk.tabs.length}
          </button>}
        <button className="ticon" title={t('打开文件')} aria-label={t('打开文件')} onClick={() => void desk.pick()}>
          <Glyph name="plus" size={16}/>
        </button>
        <button className="ticon" title={t('回放时间轴')} aria-label={t('回放时间轴')} onClick={() => navigate(`/sessions/${sessionId}/replay`)}>
          <Glyph name="history" />
        </button>
        <button
          className={'ptoggle' + (panelOpen ? ' on' : '')}
          title={t('显示/隐藏面板')}
          aria-pressed={panelOpen}
          onClick={() => setPanelOpen(!panelOpen)}
        >
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
            <rect x="1.5" y="2.5" width="13" height="11" rx="1.5" stroke="currentColor" strokeWidth="1.2" />
            <rect x="10" y="2.5" width="4.5" height="11" rx="1" fill="currentColor" opacity=".28" />
          </svg>
        </button>
      </div>
      <div className={'wsrow' + (showingFile ? ' op-showing' : '') + (showingFile && focus ? ' op-full' : '')}>
        <div className="mid">
          <BrowserPreview key={sessionId} sessionId={sessionId} stop={() => {
            void agentBridge()?.cancel(sessionId).catch(() => toast(t('暂停失败')))
          }}/>
          <div className="stream">
            <div className="col">
              <StudioSlotView slot="conversation.top" />
              <SessionStream
                previews={showingFile || previewMode() !== previewModes[0] ? undefined : desk}
                sessionId={sessionId}
                reloadEpoch={reloadEpoch}
                onReload={() => setReloadEpoch((n) => n + 1)}
                retrySignal={retrySignal}
                onJumpChange={setJumpVisible}
                jumpRef={jumpRef}
              />
            </div>
          </div>
          {/* 会话区与输入框之间的常驻状态条：编排在途 + 本轮芯片 + 回到底部 */}
          <div className="turnstrip">
            <OrchestrationBar sessionId={sessionId} />
            {task === undefined ? <TurnStatusBar todos={todos} /> : (
              <TaskProgressCard
                key={sessionId}
                task={task}
                continueDisabled={agentRunning || (composerAction !== 'resume' && text.trim() !== '' && draftKind !== 'continue')}
                onContinue={() => {
                  if (composerAction === 'resume') runPrimaryAction()
                  else focusTaskDraft('/continue-task ')
                }}
              />
            )}
            {jumpVisible ? (
              <button
                type="button"
                className="jumpbottom"
                title={t('回到底部')}
                aria-label={t('回到底部')}
                onClick={() => jumpRef.current?.()}
              >
                <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                  <path d="M8 3v9M4.2 8.2L8 12l3.8-3.8" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              </button>
            ) : null}
          </div>
          <div className="cinput">
            <div className="cin">
              {workspaceTrust !== null && !workspaceTrust.trusted ? (
                <div className="workspace-untrusted" role="status">
                  <span>{t('此工作区未受信任：当前只能读取文件，写入和命令已被禁用。')}</span>
                  <button title={t('授予此文件夹写入和命令执行权限')} onClick={trustWorkspace}>{t('信任此文件夹')}</button>
                </div>
              ) : null}
              <ComposerBar
                value={text}
                onChange={setText}
                onSend={send}
                inputRef={composerInput}
                sendBlocked={startBlocked || continueBlocked}
                primaryAction={draftKind !== undefined && !agentRunning ? 'send' : composerAction}
                onPrimaryAction={runPrimaryAction}
                sendTitle={draftKind === 'start' ? '发送任务' : draftKind === 'continue' ? '继续任务' : '发送'}
                leading={draftKind === 'start'
                  ? <TaskDraftOptions key={sessionId} value={text} onChange={setText} />
                  : draftKind === 'continue' && (
                    <p className="taskdraft taskdraft-continue" role="status">
                      {t(continueBlocked ? '没有可继续的未完成任务。' : '可在 /continue-task 后填写补充说明，再发送。')}
                    </p>
                  )}
                placeholder={t(planActive ? '只读探索中：描述你希望先了解什么…' : '继续交代任务，或补充新的要求…（运行中也可以输入，会在下一步生效）')}
                planActive={planActive}
                planReady={planReady}
                onPlanAction={planAction}
                onPlanCancel={cancelPlan}
                queued={queued}
                onGuideQueued={guideQueued}
                onEditQueued={editQueued}
                onRemoveQueued={removeQueued}
                onClearQueued={clearQueued}
                usedTokens={usage?.usedTokens ?? 0}
                contextWindowTokens={usage?.contextWindowTokens ?? null}
                orchestrationModel={meta?.role === 'router' ? orchestrationRouterModel : undefined}
                onCompact={sessionId === undefined ? undefined : () => setCompactOpen(true)}
                onSlashCommand={(name, _args) => {
                  if (sessionId === undefined) return false
                  if (name === 'compact') {
                    setCompactOpen(true)
                    return true
                  }
                  if (name === 'context') {
                    setContextOpenSignal((n) => n + 1)
                    return true
                  }
                  if (name === 'retry') {
                    setRetrySignal((n) => n + 1)
                    return true
                  }
                  if (name === 'export') {
                    const api = sessionBridge()
                    if (api === undefined) return false
                    void api
                      .export({ session_id: sessionId, format: 'bundle' })
                      .then((result) => toast(t('已导出到 {path}（SHA-256 {hash}）', { path: result.path, hash: result.sha256.slice(0, 12) })))
                      .catch((err: unknown) => toast(err instanceof Error ? err.message : t('导出会话失败')))
                    return true
                  }
                  return false
                }}
                footer={
                  <ContextBar
                    sessionId={sessionId ?? ''}
                    workspace={meta?.workspace ?? null}
                    branch={gitInfo?.branch ?? null}
                    mode={gitInfo?.mode ?? 'local'}
                    isRepo={gitInfo?.isRepo ?? false}
                    usage={usage}
                    running={agentRunning}
                    openSignal={contextOpenSignal}
                    onChanged={() => setUsageEpoch((n) => n + 1)}
                    onGitChanged={() => setGitEpoch((n) => n + 1)}
                    onCompactRequest={() => setCompactOpen(true)}
                    onOpenSettings={() => navigate('/settings', { state: { sec: 'providers' } })}
                  />
                }
              />
            </div>
          </div>
        </div>
        {showingFile && <>
          {!focus && <PanelSplitter side="right" panel={filePanel}/>}
          <aside className="right op-panel" style={{ width: filePanel.width }}>
            <FileTabs desk={desk} focus={focus} toggleFocus={() => setFocus(!focus)}
              tools={() => { setTab('files'); setFocus(false) }}/>
          </aside>
        </>}
        {panelOpen && !showingFile && (
          <>
            <PanelSplitter side="right" panel={rightPanel} />
            <RightPanel
              desk={desk}
              tab={tab}
              setTab={setTab}
              workspace={meta?.workspace ?? null}
              sessionId={sessionId}
              gitStatus={gitStatus}
              gitBusy={gitBusy}
              filesEpoch={gitEpoch}
              onRefreshGit={() => refreshGitStatus(true)}
              width={rightPanel.width}
            />
          </>
        )}
        {compactOpen && sessionId !== undefined ? (
          <CompactionDialog
            sessionId={sessionId}
            onClose={() => setCompactOpen(false)}
            onChanged={() => setUsageEpoch((n) => n + 1)}
          />
        ) : null}
      </div>
      {reviewPlan !== undefined ? (
        <PlanReviewDialog plan={reviewPlan.plan} onLater={laterPlan} onConfirm={confirmPlan} />
      ) : null}
      {shouldConfirmTrust ? (
        <div className="overlay" role="dialog" aria-modal="true" aria-labelledby="workspace-trust-title">
          <div className="modal" style={{ width: 500 }}>
            <div className="mh">
              <h3 id="workspace-trust-title" style={{ margin: 0 }}>{t('信任此文件夹？')}</h3>
            </div>
            <div className="mb" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <span>{t('未信任的文件夹只能读取。信任后，模型可以在此文件夹中修改文件并执行命令。')}</span>
              <span className="src mono">{workspaceTrust.workspace}</span>
            </div>
            <div className="mf" style={{ justifyContent: 'flex-end' }}>
              <button className="btn" onClick={() => setReadOnlyConfirmedFor(sessionId)}>{t('保持只读')}</button>
              <button className="btn primary" onClick={trustWorkspace}>{t('信任此文件夹')}</button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
    </OpenFileContext.Provider>
  )
}
