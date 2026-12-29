import { app, BrowserWindow, ipcMain, Menu, Tray } from 'electron'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createAutomation, type AgentRuntime, type Automation } from '@lcode/lcode-desktop'
import type { Draft, Panel, Request, Scope } from '@lcode/automation'
import { describe } from '@lcode/tool-automation'
import { showConfirmation, type UpdateAppearance } from './update-confirm.ts'
import { log } from './logger.ts'

const preference = () => join(app.getPath('userData'), 'automation-tray.enabled')
// Electron 33 在 Windows 读取 openAtLogin 时固定查询 AppUserModelID。
// 写入与删除也用该默认键，且为带空格的安装路径保留命令行引号。
const login = { path: `"${process.execPath}"`, args: ['--automation-tray'] }
function setLogin(on: boolean) {
  app.setLoginItemSettings({ ...login, openAtLogin: on, enabled: true })
  if (app.getLoginItemSettings(login).openAtLogin !== on)
    throw Error('无法更改 Windows 登录启动项，请检查系统启动设置')
}
const canLogin = () => process.platform === 'win32' && app.isPackaged && !process.env.PORTABLE_EXECUTABLE_DIR &&
  existsSync(join(process.resourcesPath, 'app-update.yml'))
let runner: Automation | undefined
let tray: Tray | undefined
let confirming = false
let leaving = false

export function hideToTray(win: BrowserWindow) {
  if (!tray || tray.isDestroyed()) return false
  win.hide()
  return true
}
function setTray(win: BrowserWindow, on: boolean) {
  if (!on) {
    tray?.destroy()
    tray = undefined
    return
  }
  if (tray) return
  const restore = () => {
    if (win.isDestroyed()) return
    if (win.isMinimized()) win.restore()
    win.show()
    win.focus()
  }
  tray = new Tray(join(__dirname, 'app_icon.ico'))
  tray.setToolTip('Lcode · 自动化')
  tray.on('click', restore)
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '打开 Lcode', click: restore },
    { label: '退出 Lcode 并停止调度', click: () => app.quit() },
  ]))
}

function description(d: Draft, s: Scope, trial: boolean) {
  const a = d.action
  const b = d.budget
  const action = a.kind === 'summary' ? '今日 Git 摘要' : a.kind === 'check' ? a.command
    : a.id + '@' + a.version + ' / ' + a.name + '\n输入 · ' + JSON.stringify(a.input)
  return [
    d.name, d.workspace, trial ? '仅执行一次' : describe(d.trigger), action,
    ...s.plugins,
    '允许 · ' + (s.effects.join(' / ') || '仅插件计算'),
    b.timeoutSeconds + ' 秒 / 次 · 最多 ' + b.calls + ' 次调用',
    trial ? '' : '每天 ' + b.perDay + ' 次 · 每月 ' + b.perMonth + ' 次 · 授权 ' + b.days + ' 天',
    '禁止联网和调用模型。结果保存在本机。',
    s.effects.some(x => x !== 'git' && x !== 'git log') ? '项目脚本可以修改工作区文件，请确认信任项目。' : '',
  ].filter(Boolean).join('\n')
}

export function affectedAutomations(keys: string[]) {
  if (!runner) throw Error('自动化正在初始化，请稍后重试')
  return runner.snapshot().rules.filter(r => r.status !== 'revoked' && r.status !== 'completed' &&
    r.scope.plugins.some(id => keys.includes(id))).map(r => r.name)
}

export function installAutomation(win: BrowserWindow, runtime: () => Promise<AgentRuntime>) {
  try {
    if (existsSync(preference()) && readFileSync(preference(), 'utf8') === 'on') {
      setTray(win, true)
      if (process.argv.includes('--automation-tray')) win.hide()
    }
  } catch (e) { log.error('automation', '无法开启托盘', e) }
  // 禁用托盘后残留的启动项、无效偏好和托盘初始化失败都不能留下不可见窗口。
  if (!tray && process.argv.includes('--automation-tray')) win.show()
  async function open() {
    const rt = await runtime()
    if (leaving) throw Error('正在退出')
    if (!runner) {
      runner = createAutomation(rt)
      runner.start()
    }
    return { rt, auto: runner }
  }
  void open().catch(e => log.error('automation', '自动化初始化失败', e))
  ipcMain.handle('lcode:automation', async (event, req: Request, appearance?: UpdateAppearance): Promise<Panel> => {
    if (win.isDestroyed() || event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame)
      throw Error('请求来源无效')
    const { rt, auto } = await open()
    const confirm = async (title: string, body: string, accept: string) => {
      if (confirming) throw Error('请先处理当前授权')
      confirming = true
      try { return await showConfirmation(win, { title, body, accept }, new AbortController().signal, appearance) }
      finally { confirming = false }
    }
    switch (req.op) {
      case 'list': break
      case 'enable':
      case 'trial': {
        const trial = req.op === 'trial'
        const scope = auto.preview(req.draft)
        if (await confirm(trial ? '确认试运行？' : '允许持续运行？', description(req.draft, scope, trial), trial ? '试运行' : '确认启用'))
          auto.enable(req.draft, scope, trial)
        break
      }
      case 'control': {
        const rule = auto.snapshot().rules.find(r => r.id === req.id)
        if (!rule) throw Error('找不到自动化')
        if (['resume', 'run', 'review'].includes(req.command)) {
          const title = req.command === 'review' ? '已人工核实上次结果？' : req.command === 'run' ? '立即执行一次？' : '恢复自动化？'
          if (!await confirm(title, description(rule, rule.scope, req.command === 'run'), '确认')) break
        }
        auto.control(req.id, req.command)
        break
      }
      case 'login':
        if (!canLogin() || !tray || typeof req.enabled !== 'boolean') throw Error('请先启用 Windows 托盘')
        if (!req.enabled || await confirm('登录时启动 Lcode？', '登录 Windows 时自动启动应用，运行已授权的计划。', '确认启用')) {
          if (req.enabled && (!tray || leaving)) throw Error('请先启用 Windows 托盘')
          setLogin(req.enabled)
        }
        break
      case 'background': {
        if (typeof req.enabled !== 'boolean') throw Error('无效设置')
        if (req.enabled && !await confirm('关闭窗口后继续运行？', '应用将保留在系统托盘，可通过托盘菜单完全退出。', '确认启用')) break
        if (!req.enabled && canLogin() && app.getLoginItemSettings(login).openAtLogin) setLogin(false)
        setTray(win, req.enabled)
        writeFileSync(preference(), req.enabled ? 'on' : 'off')
        break
      }
      default: throw Error('未知的自动化操作')
    }
    return {
      ...auto.snapshot(), workspaces: auto.actions.workspaces().map(w => w.path), actions: rt.plugins.studio.actions(),
      background: !!tray, canLogin: canLogin(), login: canLogin() && app.getLoginItemSettings(login).openAtLogin,
    }
  })
}

export async function stopAutomation() {
  leaving = true
  tray?.destroy()
  await runner?.close()
}
