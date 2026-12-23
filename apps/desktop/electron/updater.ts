import { app, BrowserWindow, ipcMain, type IpcMainInvokeEvent } from 'electron'
import { autoUpdater } from 'electron-updater'
import { log } from './logger.ts'
import { showUpdateConfirmation, type UpdateAppearance } from './update-confirm.ts'

/**
 * **自动更新**（Windows NSIS 安装器路径）。
 *
 * ## 为什么必须做
 *
 * 没有自动更新的桌面应用等于死产品：用户装上之后就再也拿不到修复。手动下载 exe
 * 只有极少数人会做，而 Lcode 现在每次修 bug 都要用户重装一遍。
 *
 * ## 更新源
 *
 * `electron-builder` 打包时会产出 `latest.yml`（版本、文件、sha512、大小）。
 * `electron-updater` 读这份清单决定要不要更新、下载哪个文件、校验是否通过。
 *
 * 更新源由环境变量决定，默认走 GitHub Releases：
 *
 * | 环境变量 | 用途 |
 * |---|---|
 * | `LCODE_UPDATE_FEED` | 完整覆盖 feed URL（内网镜像、私有服务器） |
 * | `LCODE_UPDATE_OWNER` / `LCODE_UPDATE_REPO` | 只改 owner/repo（默认 `JIAh-h/Lcode`） |
 * | `LCODE_UPDATE_CHANNEL` | 通道（默认 `latest`） |
 *
 * **为什么留覆盖口**：内网环境连不上 github.io 是常态。企业部署时改一个环境变量
 * 就能指到自己的镜像，不需要改代码重打包。
 *
 * ## 安全约束
 *
 * | 约束 | 做法 |
 * |---|---|
 * | 校验安装包 | `autoUpdater` 内建 sha512 校验（读 `latest.yml`），不通过就不装 |
 * | 用户决定更新 | 后台只检查版本。下载、重启安装分别由用户触发，正常退出不安装 |
 * | 开发态不更新 | `!app.isPackaged` 直接不启用——开发目录里没有安装器可比 |
 * | 便携版不更新 | 便携版没有卸载信息，`quitAndInstall` 会失败；只对安装器版启用 |
 * | 失败不弹窗 | 更新失败只写日志与状态栏提示，不打断用户当前任务 |
 *
 * **代码签名**（`CSC_LINK` / `CSC_KEY_PASSWORD`）由 electron-builder 在打包时处理，
 * 见 `docs/33-发布与自动更新.md`。未签名时 Windows SmartScreen 会拦一次，
 * `electron-updater` 自身仍能工作（sha512 校验独立于签名）。
 */

export type UpdateStatus =
  | 'idle'
  | 'checking'
  | 'available'
  | 'not-available'
  | 'downloading'
  | 'downloaded'
  | 'installing'
  | 'error'

export interface UpdateState {
  readonly status: UpdateStatus
  /** 目标版本（available / downloading / downloaded 时有值） */
  readonly version?: string | undefined
  /** 下载进度 0-100 */
  readonly percent?: number | undefined
  /** 错误信息（error 时有值） */
  readonly error?: string | undefined
  /** 是否允许用户点「重启并安装」（只有 downloaded 才为 true） */
  readonly canInstall: boolean
}

let state: UpdateState = { status: 'idle', canInstall: false }
let confirming: AbortController | undefined
/** 主窗口引用：推送状态变化用。 */
let mainWindowRef: (() => BrowserWindow | null) | null = null

function setState(next: Omit<UpdateState, 'canInstall'>): void {
  if (next.status !== 'downloaded' || next.version !== state.version) confirming?.abort()
  state = { ...next, canInstall: next.status === 'downloaded' }
  const win = mainWindowRef?.() ?? null
  if (win !== null && !win.isDestroyed()) {
    win.webContents.send('lcode:update.state', state)
  }
}

export function getUpdateState(): UpdateState {
  return state
}

/**
 * 解析更新源配置。
 *
 * `LCODE_UPDATE_FEED` 优先级最高：内网镜像通常是一个完整的静态文件 URL，
 * 没法拆成 owner/repo。
 */
function resolveFeed(): { readonly provider: 'generic'; readonly url: string } | { readonly provider: 'github'; readonly owner: string; readonly repo: string; readonly channel: string } {
  const feed = process.env['LCODE_UPDATE_FEED']
  if (feed !== undefined && feed.trim() !== '') {
    return { provider: 'generic', url: feed.trim() }
  }
  return {
    provider: 'github',
    owner: process.env['LCODE_UPDATE_OWNER'] ?? 'JIAh-h',
    repo: process.env['LCODE_UPDATE_REPO'] ?? 'Lcode',
    channel: process.env['LCODE_UPDATE_CHANNEL'] ?? 'latest',
  }
}

/**
 * 是否应该启用自动更新。
 *
 * 三个条件缺一不可：
 * 1. 打包态（开发目录里没有可比对的安装器）
 * 2. Windows（NSIS 安装器路径）
 * 3. 不是便携版（便携版没有卸载信息，`quitAndInstall` 会失败）
 */
function shouldEnable(): { readonly enabled: boolean; readonly reason: string } {
  if (!app.isPackaged) return { enabled: false, reason: '开发态不检查更新' }
  if (process.platform !== 'win32') return { enabled: false, reason: `平台 ${process.platform} 没有安装器更新路径` }
  if (process.env['PORTABLE_EXECUTABLE_DIR'] !== undefined) {
    return { enabled: false, reason: '便携版不支持自动更新（没有安装器）' }
  }
  return { enabled: true, reason: '' }
}

/**
 * 初始化自动更新。
 *
 * @param getMainWindow 取主窗口（状态推送用）
 * @param startCheck 是否立即检查一次（启动后延迟触发，避免抢首屏性能）
 */
export function initAutoUpdate(getMainWindow: () => BrowserWindow | null, startCheck: boolean): void {
  mainWindowRef = getMainWindow

  const gate = shouldEnable()
  if (!gate.enabled) {
    log.info('update', '自动更新未启用', { reason: gate.reason })
    return
  }

  const feed = resolveFeed()
  if (feed.provider === 'generic') {
    autoUpdater.setFeedURL({ provider: 'generic', url: feed.url })
    log.info('update', '使用自定义更新源', { url: feed.url })
  } else {
    autoUpdater.setFeedURL({ provider: 'github', owner: feed.owner, repo: feed.repo })
    log.info('update', '使用 GitHub Releases 更新源', { owner: feed.owner, repo: feed.repo, channel: feed.channel })
  }

  // 两个默认值均为 true。尤其是后者会在下载完成时注册退出安装回调。
  autoUpdater.autoDownload = false
  autoUpdater.autoInstallOnAppQuit = false

  autoUpdater.on('checking-for-update', () => {
    log.info('update', '正在检查更新')
    setState({ status: 'checking' })
  })

  autoUpdater.on('update-available', (info) => {
    log.info('update', '发现新版本', { version: info.version, releaseDate: info.releaseDate })
    setState({ status: 'available', version: info.version })
  })

  autoUpdater.on('update-not-available', (info) => {
    log.info('update', '已是最新版本', { version: info.version })
    setState({ status: 'not-available', version: info.version })
  })

  autoUpdater.on('download-progress', (progress) => {
    if (state.status !== 'downloading') return
    const percent = Math.round(progress.percent)
    log.info('update', '下载中', { percent, transferred: progress.transferred, total: progress.total })
    setState({ status: 'downloading', version: state.version, percent })
  })

  autoUpdater.on('update-downloaded', (info) => {
    if (state.status !== 'downloading' || info.version !== state.version) return
    log.info('update', '下载完成，等待用户确认安装', { version: info.version })
    setState({ status: 'downloaded', version: info.version, percent: 100 })
  })

  autoUpdater.on('error', (err) => {
    /*
     * 更新失败**不弹窗**：它不影响用户当前能做的事（应用照常运行），
     * 弹窗只会打断任务。错误写进日志，状态栏给一个低优先级的提示。
     */
    const message = err instanceof Error ? err.message : String(err)
    log.warn('update', '更新失败', { error: message })
    setState({ status: 'error', error: message })
  })

  if (startCheck) {
    /*
     * 延迟 15 秒再查：启动头几秒主进程在装配模型、起插件、读设置，
     * 这时发网络请求只会让首屏变慢。用户也不会在打开应用的头 15 秒就关心更新。
     */
    setTimeout(() => {
      if (state.status === 'idle') void checkForUpdatesNow()
    }, 15_000)
  }
}

/** 手动触发一次检查（设置页按钮 / 菜单项）。 */
export async function checkForUpdatesNow(): Promise<UpdateState> {
  if (!['idle', 'error', 'not-available'].includes(state.status)) return state
  const gate = shouldEnable()
  if (!gate.enabled) {
    setState({ status: 'error', error: gate.reason })
    return state
  }
  try {
    await autoUpdater.checkForUpdates()
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err)
    log.warn('update', '手动检查更新失败', { error: message })
    setState({ status: 'error', error: message })
  }
  return state
}

async function downloadUpdate(version: string): Promise<void> {
  if (!version || state.status !== 'available' || version !== state.version) return
  setState({ status: 'downloading', version, percent: 0 })
  try {
    await autoUpdater.downloadUpdate()
  } catch (err) {
    setState({ status: 'error', error: err instanceof Error ? err.message : String(err) })
  }
}

async function confirmInstall(win: BrowserWindow, version: string, appearance?: UpdateAppearance): Promise<void> {
  if (confirming || !version || state.status !== 'downloaded' || version !== state.version) return
  confirming = new AbortController()
  try {
    const accepted = await showUpdateConfirmation(win, version, confirming.signal, appearance)
    if (!accepted || confirming.signal.aborted || win.isDestroyed() || win !== mainWindowRef?.() ||
        state.status !== 'downloaded' || state.version !== version) return
    setState({ status: 'installing', version })
    log.info('update', '用户确认安装，重启中', { version })
    autoUpdater.quitAndInstall(false, true)
  } catch (err) {
    setState({ status: 'error', error: err instanceof Error ? err.message : String(err) })
  } finally {
    confirming = undefined
  }
}

function senderWindow(event: IpcMainInvokeEvent) {
  const win = mainWindowRef?.()
  if (win && !win.isDestroyed() && event.sender === win.webContents && event.senderFrame === win.webContents.mainFrame) return win
}

/** 读取状态和检查版本没有下载副作用。只有主窗口能请求下载和弹出安装确认。 */
export function registerUpdateIpc(): void {
  ipcMain.handle('lcode:update.state', (): UpdateState => state)
  ipcMain.handle('lcode:update.check', async (): Promise<UpdateState> => checkForUpdatesNow())
  ipcMain.handle('lcode:update.download', (event, version: string) => {
    if (senderWindow(event)) return downloadUpdate(version)
  })
  ipcMain.handle('lcode:update.install', (event, version: string, appearance?: UpdateAppearance) => {
    const win = senderWindow(event)
    if (win) return confirmInstall(win, version, appearance)
  })
}
