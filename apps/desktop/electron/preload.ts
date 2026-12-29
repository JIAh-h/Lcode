import { contextBridge, ipcRenderer, webUtils } from 'electron'
import type { CenterCatalog, CenterRequest, CenterResult } from './plugin-exchange.ts'
import type { UpdateAppearance } from './update-confirm.ts'
import type { Panel, Request } from '@lcode/automation'
import type { BrowserPreview } from './ui-preview.ts'
import type { PreviewBounds, PreviewDocument, PreviewMount, PreviewRef, PreviewStatus } from './preview-contract.ts'

/**
 * preload（文档 20 §7.1 硬性）：contextBridge 白名单 API。
 * 只暴露明确的方法，**不暴露 ipcRenderer**。
 * 契约对齐 21 §2.13 UI IPC 通道对照。
 */
const api = {
  sandboxed: process.sandboxed === true && process.contextIsolated === true,
  getVersion: (): Promise<string> => ipcRenderer.invoke('app:get-version'),
  getTheme: (): Promise<'light' | 'dark'> => ipcRenderer.invoke('app:get-theme'),
  /** 主题变化时同步窗口控制按钮（最小化/最大化/关闭）的底色与图标色 */
  setWindowOverlayTheme: (theme: 'light' | 'dark'): Promise<void> => ipcRenderer.invoke('app:set-overlay-theme', theme),
  openSettings: (): Promise<string> => ipcRenderer.invoke('shell:open-settings'),
  /** 界面语言：读取已落盘的偏好（首次启动为 null） */
  getLocale: (): Promise<string | null> => ipcRenderer.invoke('app:get-locale'),
  /** 界面语言：写入偏好（主进程落盘） */
  setLocale: (locale: string): Promise<void> => ipcRenderer.invoke('app:set-locale', locale),
  /** 系统文件夹选择框；取消返回 null。`title` 由渲染进程按当前语言传入 */
  chooseFolder: (title?: string): Promise<string | null> => ipcRenderer.invoke('dialog:choose-folder', title),
  /** 系统文件选择框（附件）；取消返回 null */
  chooseFile: (title?: string): Promise<string | null> => ipcRenderer.invoke('dialog:choose-file', title),
  /** 选择单个 SKILL.md */
  chooseSkillMarkdown: (title?: string): Promise<string | null> => ipcRenderer.invoke('dialog:choose-skill-markdown', title),
  /** 选择技能 zip */
  chooseSkillArchive: (title?: string): Promise<string | null> => ipcRenderer.invoke('dialog:choose-skill-archive', title),
  /** 导入会话：只选 JSONL，单选（P8-01） */
  chooseSessionFile: (title?: string): Promise<string | null> => ipcRenderer.invoke('dialog:choose-session-file', title),
  /** 请求关闭窗口（走主进程的关闭确认；window.close() 会绕过确认） */
  requestClose: (): Promise<void> => ipcRenderer.invoke('app:request-close'),
  /** 主进程请求渲染层展示关闭确认 */
  onCloseRequest: (handler: () => void): (() => void) => {
    const listener = (): void => handler()
    ipcRenderer.on('lcode:app.close-request', listener)
    return () => {
      ipcRenderer.off('lcode:app.close-request', listener)
    }
  },
  answerClose: (input: { decision: 'cancel' | 'minimize' | 'quit'; remember: boolean }): Promise<void> =>
    ipcRenderer.invoke('app:close-answer', input),
  /** 已展示自绘确认框（主进程据此不再回落原生对话框） */
  ackClose: (): Promise<void> => ipcRenderer.invoke('app:close-ack'),
  /** 用系统浏览器打开链接（仅 http/https） */
  openExternal: (url: string): Promise<void> => ipcRenderer.invoke('app:open-external', url),
  /** 侧栏本地视图状态（置顶 / 归档 / 折叠） */
  getSidebar: (): Promise<unknown> => ipcRenderer.invoke('app:get-sidebar'),
  setSidebar: (input: unknown): Promise<unknown> => ipcRenderer.invoke('app:set-sidebar', input),
  /** 拖拽文件 → 本地绝对路径（Electron 32+ 移除了 File.path，用 webUtils 解析） */
  pathForFile: (file: File): string => webUtils.getPathForFile(file),
  /** 拖入路径的文件类型（文件/文件夹）；拿不到返回 null */
  pathKind: (path: string): Promise<{ kind: 'file' | 'folder' | null }> =>
    ipcRenderer.invoke('lcode:path.kind', { path }),

  // ─── 模型配置（21 §2.7 `model.*`；批次④）───
  //
  // 每个方法都是**薄转发**：主进程侧才是权威（文档 20「main 持状态、renderer 只渲染」）。
  // 这里不放任何业务判断——渲染进程是不可信的（21 §1.1 边界②），校验必须在主进程做。
  model: {
    /** 已配置的供应商与自定义模型清单（**不含凭据值**，只有引用名） */
    list: (): Promise<unknown> => ipcRenderer.invoke('lcode:model.list'),
    /** 保存一份自定义模型（含 API Key；值由主进程写进凭据存储，不进 settings） */
    save: (input: unknown): Promise<unknown> => ipcRenderer.invoke('lcode:model.save', input),
    /** 供应商对单个模型给出的资源上限（拿不到返回空对象） */
    limits: (input: unknown): Promise<unknown> => ipcRenderer.invoke('lcode:model.limits', input),
    /** 用未保存的 URL/Key 探测可用模型（测试连接） */
    discover: (input: unknown): Promise<unknown> => ipcRenderer.invoke('lcode:model.discover', input),
    /** 用未保存的 URL/Key 查单个模型的窗口上限（下拉选中后用） */
    limitsUnsaved: (input: unknown): Promise<unknown> => ipcRenderer.invoke('lcode:model.limitsUnsaved', input),
    remove: (name: string): Promise<unknown> => ipcRenderer.invoke('lcode:model.remove', name),
    /** 连通性自检（"测试连接"）。**永不抛错**，返回六类归因之一 */
    probe: (input: unknown): Promise<unknown> => ipcRenderer.invoke('lcode:model.probe', input),
    setDefault: (input: unknown): Promise<unknown> => ipcRenderer.invoke('lcode:model.setDefault', input),
    getDefault: (): Promise<unknown> => ipcRenderer.invoke('lcode:model.getDefault'),
    /** 某个凭据引用有没有值（**只回布尔**，值不进渲染进程） */
    hasCredential: (ref: string): Promise<boolean> => ipcRenderer.invoke('lcode:model.hasCredential', ref),
  },

  /**
   * 跨会话编排的模型配置（docs/26 §3.2）。
   *
   * Router 只做判断与派发，配轻模型就够。`routerModel: null` 表示跟随默认模型。
   * 改完重开应用生效（路由规则在装配时构造）。
   */
  orchestration: {
    get: (): Promise<unknown> => ipcRenderer.invoke('lcode:orchestration.get'),
    setRouterModel: (input: unknown): Promise<unknown> => ipcRenderer.invoke('lcode:orchestration.setRouterModel', input),
    /** 新建编排会话时的默认档位（auto / observe）；默认 auto */
    setDefaultMode: (input: unknown): Promise<unknown> => ipcRenderer.invoke('lcode:orchestration.setDefaultMode', input),
    /** 某个会话当前的档位（传 sessionId 按会话解析，否则读全局兜底） */
    mode: (input?: unknown): Promise<unknown> => ipcRenderer.invoke('lcode:orchestration.mode', input),
    /** 切换档位；传 sessionId 只改那个会话（落事件，可回放） */
    setMode: (input: unknown): Promise<unknown> => ipcRenderer.invoke('lcode:orchestration.setMode', input),
    /** 某个 Router 下的在途 worker */
    workers: (input: unknown): Promise<unknown> => ipcRenderer.invoke('lcode:orchestration.workers', input),
    /** 取消一个 worker 的当前回合（取消隔离的出口） */
    cancelWorker: (input: unknown): Promise<unknown> => ipcRenderer.invoke('lcode:orchestration.cancelWorker', input),
  },

  /** 内容寻址附件：图片缩略图按需读取，避免把 base64 一次性全塞进渲染层 */
  attachments: {
    read: (input: unknown): Promise<unknown> => ipcRenderer.invoke('lcode:attachments.read', input),
  },

  /** 本地技能目录与管理（用户 ~/.lcode/skills 可写，工作区 .lcode/skills 只读） */
  skills: {
    list: (): Promise<unknown> => ipcRenderer.invoke('lcode:skills.list'),
    import: (input: unknown): Promise<unknown> => ipcRenderer.invoke('lcode:skills.import', input),
    remove: (input: unknown): Promise<unknown> => ipcRenderer.invoke('lcode:skills.remove', input),
  },

  // ─── 对话（T5.3；21 §2.2/§2.13）───
  session: {
    list: (input?: unknown): Promise<unknown> => ipcRenderer.invoke('lcode:session.list', input),
    create: (input: unknown): Promise<unknown> => ipcRenderer.invoke('lcode:session.create', input),
    /** 打开会话：返回 meta + 已有历史，并开始推送它之后的事件 */
    open: (sessionId: string, view?: 'conversation'): Promise<unknown> => ipcRenderer.invoke('lcode:session.open', sessionId, view),
    /** 取更早的历史（按轮边界切），用于"加载更早"。与回放用的 history 无关。 */
    pageHistory: (input: unknown): Promise<unknown> => ipcRenderer.invoke('lcode:session.pageHistory', input),
    /** 产物卡片的逐行 diff：悬停某个文件时才取（首屏不下发，省 85% 体积） */
    diff: (input: unknown): Promise<unknown> => ipcRenderer.invoke('lcode:session.diff', input),
    delete: (input: unknown): Promise<unknown> => ipcRenderer.invoke('lcode:session.delete', input),
    restore: (input: unknown): Promise<unknown> => ipcRenderer.invoke('lcode:session.restore', input),
    rename: (input: unknown): Promise<unknown> => ipcRenderer.invoke('lcode:session.rename', input),
    purge: (input: unknown): Promise<unknown> => ipcRenderer.invoke('lcode:session.purge', input),
    trash: (): Promise<unknown> => ipcRenderer.invoke('lcode:session.trash'),
    emptyTrash: (): Promise<unknown> => ipcRenderer.invoke('lcode:session.emptyTrash'),
    /** 各目录的真实占用（设置页「记忆」分区） */
    storageUsage: (): Promise<unknown> => ipcRenderer.invoke('lcode:storage.usage'),
    export: (input: unknown): Promise<unknown> => ipcRenderer.invoke('lcode:session.export', input),
    import: (input: unknown): Promise<unknown> => ipcRenderer.invoke('lcode:session.import', input),
    fork: (input: unknown): Promise<unknown> => ipcRenderer.invoke('lcode:session.fork', input),
    /** 回放时的精确请求快照；主进程只接受 session id 与事件序号。 */
    history: (input: unknown): Promise<unknown> => ipcRenderer.invoke('lcode:session.history', input),
    /** 大事件 payload 按需读取，避免随打开会话一次性传给渲染进程。 */
    body: (input: unknown): Promise<unknown> => ipcRenderer.invoke('lcode:event.body', input),
    /** 某次工具调用的权限、审批与沙箱证据。 */
    why: (input: unknown): Promise<unknown> => ipcRenderer.invoke('lcode:trace.why', input),
    /** 已闭合轮的只读检查点。 */
    checkpoints: (input: unknown): Promise<unknown> => ipcRenderer.invoke('lcode:session.checkpoints', input),
    fileCheckpoints: (input: unknown): Promise<unknown> => ipcRenderer.invoke('lcode:session.fileCheckpoints', input),
    restoreCheckpoint: (input: unknown): Promise<unknown> => ipcRenderer.invoke('lcode:session.checkpoint.restore', input),
    /** 编辑后重发：回退文件与日志到该提问之前，再把它重新发出去 */
    rewindSend: (input: unknown): Promise<unknown> => ipcRenderer.invoke('lcode:session.rewindSend', input),
    /** 重试最后一轮（仅限没有执行过工具的回合），清掉失败回答后原样重发 */
    retryTurn: (input: unknown): Promise<unknown> => ipcRenderer.invoke('lcode:session.retryTurn', input),
    /** 输入框状态栏：当前会话的上下文占用估算 */
    contextUsage: (sessionId: string): Promise<unknown> => ipcRenderer.invoke('lcode:session.contextUsage', sessionId),
    /** 手动压缩较早历史（当前默认模型生成摘要） */
    compact: (sessionId: string): Promise<unknown> => ipcRenderer.invoke('lcode:session.compact', sessionId),
    /** 压缩预览：生成摘要但不改日志 */
    compactPreview: (input: unknown): Promise<unknown> => ipcRenderer.invoke('lcode:session.compactPreview', input),
    compactApply: (input: unknown): Promise<unknown> => ipcRenderer.invoke('lcode:session.compactApply', input),
    compactUndo: (input: unknown): Promise<unknown> => ipcRenderer.invoke('lcode:session.compactUndo', input),
    /** 固定/屏蔽某一轮 */
    marker: (input: unknown): Promise<unknown> => ipcRenderer.invoke('lcode:session.marker', input),
    /** 订阅结构/表面事件（即时） */
    onEvent: (handler: (payload: unknown) => void): (() => void) => {
      const listener = (_e: unknown, payload: unknown): void => handler(payload)
      ipcRenderer.on('lcode:session.event', listener)
      return () => ipcRenderer.removeListener('lcode:session.event', listener)
    },
    /** 订阅流式 chunk（**批量**到达，见主进程的合帧逻辑） */
    onChunks: (handler: (payload: unknown) => void): (() => void) => {
      const listener = (_e: unknown, payload: unknown): void => handler(payload)
      ipcRenderer.on('lcode:session.chunks', listener)
      return () => ipcRenderer.removeListener('lcode:session.chunks', listener)
    },
    /**
     * 订阅"这一轮失败了"。
     *
     * 事件流里 `turn/end {reason:'error'}` **不带原因**（那是个纯终态），而失败的那个
     * Promise 在主进程侧被 `enqueue` 的空 settle 吞掉了——渲染层永远看不到它。
     * 所以失败原因走这条单独的通道过来，界面才有东西可显示。
     */
    onTurnFailed: (handler: (payload: unknown) => void): (() => void) => {
      const listener = (_e: unknown, payload: unknown): void => handler(payload)
      ipcRenderer.on('lcode:session.turnFailed', listener)
      return () => ipcRenderer.removeListener('lcode:session.turnFailed', listener)
    },
    /** 任何窗口完成创建、删除、恢复或分叉后，刷新侧栏会话树。 */
    onChanged: (handler: (payload: unknown) => void): (() => void) => {
      const listener = (_e: unknown, payload: unknown): void => handler(payload)
      ipcRenderer.on('lcode:session.changed', listener)
      return () => ipcRenderer.removeListener('lcode:session.changed', listener)
    },
  },
  agent: {
    send: (input: unknown): Promise<unknown> => ipcRenderer.invoke('lcode:agent.send', input),
    steer: (input: unknown): Promise<unknown> => ipcRenderer.invoke('lcode:agent.steer', input),
    queue: {
      list: (input: unknown): Promise<unknown> => ipcRenderer.invoke('lcode:agent.queue.list', input),
      edit: (input: unknown): Promise<unknown> => ipcRenderer.invoke('lcode:agent.queue.edit', input),
      remove: (input: unknown): Promise<unknown> => ipcRenderer.invoke('lcode:agent.queue.remove', input),
      clear: (input: unknown): Promise<unknown> => ipcRenderer.invoke('lcode:agent.queue.clear', input),
      guide: (input: unknown): Promise<unknown> => ipcRenderer.invoke('lcode:agent.queue.guide', input),
    },
    cancel: (sessionId: string): Promise<unknown> => ipcRenderer.invoke('lcode:agent.cancel', sessionId),
    resume: (sessionId: string): Promise<unknown> => ipcRenderer.invoke('lcode:agent.resume', sessionId),
  },
  plan: {
    enter: (input: unknown): Promise<unknown> => ipcRenderer.invoke('lcode:plan.enter', input),
    confirm: (input: unknown): Promise<unknown> => ipcRenderer.invoke('lcode:plan.confirm', input),
    /** 退出只读探索（未提交计划时也能退出，避免被锁在计划模式里） */
    cancel: (input: unknown): Promise<unknown> => ipcRenderer.invoke('lcode:plan.cancel', input),
  },
  workspaceTrust: {
    list: (): Promise<unknown> => ipcRenderer.invoke('lcode:workspace-trust.list'),
    set: (input: unknown): Promise<unknown> => ipcRenderer.invoke('lcode:workspace-trust.set', input),
  },
  /**
   * 记忆（docs/28）：用户偏好 + 项目约定。
   *
   * `read` 返回的是**真正会注入系统提示词的文本**（已按 200 行 / 25KB 裁剪），
   * 不是磁盘原文——界面要能回答"模型到底记住了什么"。
   */
  memory: {
    read: (input: unknown): Promise<unknown> => ipcRenderer.invoke('lcode:memory.read', input),
    readUser: (): Promise<unknown> => ipcRenderer.invoke('lcode:memory.readUser'),
    writeUser: (input: unknown): Promise<unknown> => ipcRenderer.invoke('lcode:memory.writeUser', input),
  },
  /**
   * 自动更新（docs/33）。
   *
   * `state` 读当前状态；`onState` 订阅主进程推送的状态变化（下载进度等）。
   * 安装永远由用户点「重启并安装」触发——不静默重启。
   */
  preview: {
    pick: (sessionId: string): Promise<PreviewRef[]> => ipcRenderer.invoke('preview:pick', sessionId),
    release: (grant: string): Promise<void> => ipcRenderer.invoke('preview:release', grant),
    read: (file: PreviewRef): Promise<PreviewDocument> => ipcRenderer.invoke('preview:read', file),
    mount: (request: PreviewMount): Promise<void> => ipcRenderer.invoke('preview:mount', request),
    bounds: (id: string, rect: PreviewBounds | null): Promise<void> => ipcRenderer.invoke('preview:bounds', id, rect),
    close: (id: string): Promise<void> => ipcRenderer.invoke('preview:close', id),
    onStatus: (handler: (s: PreviewStatus) => void) => {
      const listener = (_event: unknown, status: PreviewStatus) => handler(status)
      ipcRenderer.on('preview:status', listener)
      return () => { ipcRenderer.off('preview:status', listener) }
    },
  },
  onBrowserPreview: (handler: (preview: BrowserPreview) => void) => {
    const listener = (_event: unknown, preview: BrowserPreview) => handler(preview)
    ipcRenderer.on('lcode:ui.preview', listener)
    return () => { ipcRenderer.off('lcode:ui.preview', listener) }
  },
  automation: (input: Request, appearance?: UpdateAppearance): Promise<Panel> =>
    ipcRenderer.invoke('lcode:automation', input, appearance),
  update: {
    state: (): Promise<unknown> => ipcRenderer.invoke('lcode:update.state'),
    check: (): Promise<unknown> => ipcRenderer.invoke('lcode:update.check'),
    download: (version: string): Promise<void> => ipcRenderer.invoke('lcode:update.download', version),
    install: (version: string, appearance?: UpdateAppearance): Promise<void> =>
      ipcRenderer.invoke('lcode:update.install', version, appearance),
    /** 订阅状态变化；返回取消订阅函数 */
    onState: (handler: (state: unknown) => void): (() => void) => {
      const listener = (_e: unknown, state: unknown): void => handler(state)
      ipcRenderer.on('lcode:update.state', listener as never)
      return (): void => {
        ipcRenderer.off('lcode:update.state', listener as never)
      }
    },
  },
  /**
   * 渲染层插件（docs/30 §9）：已启用插件声明的 client 入口源码。
   *
   * 返回**源码字符串**而不是路径：渲染进程在 dev 走 http、生产走 file://，
   * 而插件文件在 `~/.lcode/plugins/` 下，两种协议下直接 import 那个绝对路径都不行。
   */
  clientPlugins: (): Promise<unknown> => ipcRenderer.invoke('lcode:plugins.clientBundles'),
  /** 渲染层加载结果回传（只为可观测性：渲染进程的 console 不总会转发到终端） */
  clientPluginsReport: (input: unknown): Promise<unknown> => ipcRenderer.invoke('lcode:plugins.clientReport', input),
  /** 输入框状态栏 / 右侧变更面板：工作区 Git 信息、状态与分支切换 */
  workspace: {
    gitInfo: (path: string): Promise<unknown> => ipcRenderer.invoke('lcode:workspace.gitInfo', path),
    gitStatus: (path: string): Promise<unknown> => ipcRenderer.invoke('lcode:workspace.gitStatus', path),
    gitBranches: (path: string): Promise<unknown> => ipcRenderer.invoke('lcode:workspace.gitBranches', path),
    gitSwitch: (input: unknown): Promise<unknown> => ipcRenderer.invoke('lcode:workspace.gitSwitch', input),
    gitDiff: (input: unknown): Promise<unknown> => ipcRenderer.invoke('lcode:workspace.gitDiff', input),
    /** 右侧「文件」面板：工作区文件清单（Git 仓库按 .gitignore 过滤）与只读预览 */
    tree: (path: string): Promise<unknown> => ipcRenderer.invoke('lcode:workspace.tree', path),
    readFile: (input: unknown): Promise<unknown> => ipcRenderer.invoke('lcode:workspace.readFile', input),
  },
  permissions: {
    get: (): Promise<unknown> => ipcRenderer.invoke('lcode:permissions.get'),
    set: (input: unknown): Promise<unknown> => ipcRenderer.invoke('lcode:permissions.set', input),
  },
  /** Agent 预设：全局默认模式（标准 / 创造占位），与权限档位正交 */
  agentPreset: {
    get: (): Promise<unknown> => ipcRenderer.invoke('lcode:agentPreset.get'),
    set: (input: unknown): Promise<unknown> => ipcRenderer.invoke('lcode:agentPreset.set', input),
    list: (): Promise<unknown> => ipcRenderer.invoke('lcode:agentPreset.list'),
  },
  /** web 工具按工作区记住的域名白名单 */
  webAllowlist: {
    list: (): Promise<unknown> => ipcRenderer.invoke('lcode:webAllowlist.list'),
    remove: (input: unknown): Promise<unknown> => ipcRenderer.invoke('lcode:webAllowlist.remove', input),
    prune: (): Promise<unknown> => ipcRenderer.invoke('lcode:webAllowlist.prune'),
  },
  /** 跨会话网络请求审计（只读记录 + 清空） */
  networkAudit: {
    list: (input?: unknown): Promise<unknown> => ipcRenderer.invoke('lcode:networkAudit.list', input),
    clear: (): Promise<unknown> => ipcRenderer.invoke('lcode:networkAudit.clear'),
  },
  /** 网页搜索（Tavily）；Key 只进主进程凭据存储，状态接口只回布尔/来源 */
  webSearch: {
    status: (): Promise<unknown> => ipcRenderer.invoke('lcode:webSearch.status'),
    save: (input: unknown): Promise<unknown> => ipcRenderer.invoke('lcode:webSearch.save', input),
    remove: (): Promise<unknown> => ipcRenderer.invoke('lcode:webSearch.remove'),
    test: (input: unknown): Promise<unknown> => ipcRenderer.invoke('lcode:webSearch.test', input),
  },
  /** MCP 客户端：~/.lcode/mcp.json 配置、连接状态与重连 */
  mcp: {
    status: (): Promise<unknown> => ipcRenderer.invoke('lcode:mcp.status'),
    config: (): Promise<unknown> => ipcRenderer.invoke('lcode:mcp.config'),
    save: (input: unknown): Promise<unknown> => ipcRenderer.invoke('lcode:mcp.save', input),
    reload: (): Promise<unknown> => ipcRenderer.invoke('lcode:mcp.reload'),
  },
  /** 仓库语义索引：embedding 配置、索引状态与重建 */
  codeIndex: {
    status: (): Promise<unknown> => ipcRenderer.invoke('lcode:codeIndex.status'),
    config: (): Promise<unknown> => ipcRenderer.invoke('lcode:codeIndex.config'),
    save: (input: unknown): Promise<unknown> => ipcRenderer.invoke('lcode:codeIndex.save', input),
    rebuild: (input: unknown): Promise<unknown> => ipcRenderer.invoke('lcode:codeIndex.rebuild', input),
    clear: (input?: unknown): Promise<unknown> => ipcRenderer.invoke('lcode:codeIndex.clear', input),
  },
  studio: {
    request: (data: unknown): Promise<unknown> => ipcRenderer.invoke('lcode:studio', data),
    watch: (fn: () => void): (() => void) => {
      const listener = () => fn()
      ipcRenderer.on('lcode:studio.changed', listener)
      return () => { ipcRenderer.off('lcode:studio.changed', listener) }
    },
  },
  plugins: {
    catalog: (): Promise<CenterCatalog> => ipcRenderer.invoke('lcode:plugins.catalog'),
    exchange: (request: CenterRequest, appearance?: UpdateAppearance): Promise<CenterResult> => ipcRenderer.invoke('lcode:plugins.exchange', request, appearance),
    onChange: (handler: () => void) => {
      ipcRenderer.on('lcode:plugins.changed', handler)
      return () => { ipcRenderer.off('lcode:plugins.changed', handler) }
    },
    list: (): Promise<unknown> => ipcRenderer.invoke('lcode:plugins.list'),
    inspect: (): Promise<unknown> => ipcRenderer.invoke('lcode:plugins.inspect'),
    install: (input: unknown): Promise<unknown> => ipcRenderer.invoke('lcode:plugins.install', input),
    activate: (input: unknown): Promise<unknown> => ipcRenderer.invoke('lcode:plugins.activate', input),
    deactivate: (input: unknown): Promise<unknown> => ipcRenderer.invoke('lcode:plugins.deactivate', input),
    uninstall: (input: unknown): Promise<unknown> => ipcRenderer.invoke('lcode:plugins.uninstall', input),
    /** 内置能力的禁用列表（docs/30 §P2）；改动需重启生效 */
    disabledList: (): Promise<unknown> => ipcRenderer.invoke('lcode:plugins.disabled.list'),
    disabledSet: (input: unknown): Promise<unknown> => ipcRenderer.invoke('lcode:plugins.disabled.set', input),
  },
  app: {
    /** 重启应用（插件启停后让改动真正生效） */
    relaunch: (): Promise<unknown> => ipcRenderer.invoke('lcode:app.relaunch'),
  },
  runtime: {
    composition: (): Promise<unknown> => ipcRenderer.invoke('lcode:runtime.composition'),
    /** 内置插件总览（只读）：会话/全局、按模式的配置与运行状态 */
    builtinPlugins: (): Promise<unknown> => ipcRenderer.invoke('lcode:runtime.builtinPlugins'),
  },
  /** 系统沙箱状态（设置页只读展示） */
  sandbox: {
    status: (): Promise<unknown> => ipcRenderer.invoke('lcode:sandbox.status'),
  },
  tasks: {
    list: (input: unknown): Promise<unknown> => ipcRenderer.invoke('lcode:tasks.list', input),
    readJob: (input: unknown): Promise<unknown> => ipcRenderer.invoke('lcode:tasks.job.read', input),
    killJob: (input: unknown): Promise<unknown> => ipcRenderer.invoke('lcode:tasks.job.kill', input),
    readTerminal: (input: unknown): Promise<unknown> => ipcRenderer.invoke('lcode:tasks.terminal.read', input),
    closeTerminal: (input: unknown): Promise<unknown> => ipcRenderer.invoke('lcode:tasks.terminal.close', input),
  },
  approval: {
    /**
     * 订阅审批问题（12 §5）。
     *
     * **不订阅 = 没人应答 = fail-closed**（D11）：内核那边会落成 `unavailable`
     * 并拒绝执行。所以这条通道断了不会让危险操作溜过去——这正是不需要
     * "默认放行"来保证可用性的原因。
     */
    onAsked: (handler: (payload: unknown) => void): (() => void) => {
      const listener = (_e: unknown, payload: unknown): void => handler(payload)
      ipcRenderer.on('lcode:approval.asked', listener)
      return () => ipcRenderer.removeListener('lcode:approval.asked', listener)
    },
    /** 回答。同一个 callId 只能答一次（二次应答报错——一次审批只管一次） */
    answer: (input: unknown): Promise<unknown> => ipcRenderer.invoke('lcode:approval.answer', input),
    /** 当前还挂着的问题（窗口刷新后据此恢复弹窗，返回完整请求而非只有 callId） */
    pending: (): Promise<unknown> => ipcRenderer.invoke('lcode:approval.pending'),
  },
} as const

export type LcodeBridge = typeof api

contextBridge.exposeInMainWorld('lcode', api)
