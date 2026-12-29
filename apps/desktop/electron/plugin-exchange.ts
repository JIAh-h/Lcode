import { dialog, ipcMain, type BrowserWindow } from 'electron'
import { open, writeFile } from 'node:fs/promises'
import { basename, extname } from 'node:path'
import { randomUUID } from 'node:crypto'
import { MAX_PACKAGE_BYTES, type AgentRuntime, type ExchangeRequest, type Publisher } from '@lcode/lcode-desktop'
import { affectedAutomations } from './automation.ts'
import { showConfirmation, type UpdateAppearance } from './update-confirm.ts'

type Exchange = AgentRuntime['plugins']['exchange']
type Plan = Awaited<ReturnType<Exchange['inspect']>>
export type CenterCatalog = ReturnType<Exchange['catalog']> & {
  items: {
    id: string
    version: string
    name: string
    enabled: boolean
    active: boolean
    studio: boolean
    owned: boolean
    managed: boolean
    problem: string
  }[]
}
export type CenterRequest =
  | { op: 'open' }
  | { op: 'choose'; token: string; id: string; key: string; provider: string }
  | { op: 'apply'; token: string }
  | { op: 'cancel' }
  | { op: 'export'; selection: { id: string; version: string }[]; meta: Publisher }
  | { op: 'manage'; action: 'pause' | 'resume' | 'rollback' | 'remove'; group: string }
export type CenterResult = { review?: Plan & { token: string; automations: string[] }; message?: string }
const verbs = {
  import: '安装并启用',
  upgrade: '升级并启用',
  rollback: '回退并启用',
  pause: '停用',
  resume: '重新启用',
  remove: '卸载',
}
const single = 'lcode-plugin',
  multi = 'lcode-bundle'
async function readPackage(win: BrowserWindow) {
  const picked = await dialog.showOpenDialog(win, {
    title: '检查本地插件包',
    properties: ['openFile'],
    filters: [{ name: 'Lcode', extensions: [single, multi] }],
  })
  const path = picked.filePaths[0]
  if (picked.canceled || !path) return
  const handle = await open(path, 'r')
  try {
    const info = await handle.stat()
    if (!info.isFile() || info.size > MAX_PACKAGE_BYTES) throw Error('请选择 4 MiB 以内的插件包')
    const bytes = Buffer.alloc(info.size)
    await handle.read(bytes, 0, bytes.length, 0)
    return { bytes, extension: extname(path).toLowerCase() }
  } finally {
    await handle.close()
  }
}
function affected(plan: Plan) {
  return affectedAutomations([...plan.stop, ...plan.start, ...plan.remove])
}
export async function savePackage(
  win: BrowserWindow,
  exchange: Exchange,
  selection: { id: string; version: string }[],
  meta: Publisher,
  signal?: AbortSignal,
) {
  const ext = selection.length > 1 ? multi : single
  if (
    !selection.length ||
    selection.length > 16 ||
    selection.some(
      (p) =>
        !p ||
        typeof p.id !== 'string' ||
        !/^([a-z0-9]+[.-])+[a-z0-9]+$/.test(p.id) ||
        typeof p.version !== 'string' ||
        !/^\d+\.\d+\.\d+$/.test(p.version),
    )
  )
    throw Error('请核对需要导出的版本')
  if (signal) {
    signal.throwIfAborted()
    const body = [
      meta.name + ' · ' + meta.publisher,
      meta.description,
      ...selection.map((p) => p.id + '@' + p.version),
      '将以本机身份签名。请确认清单和源码不含私密信息。',
    ].join('\n')
    if (!(await showConfirmation(win, { title: '签名并导出插件？', body, accept: '选择保存位置' }, signal))) return
  }
  const path = await dialog.showSaveDialog(win, {
    title: '导出签名插件包',
    defaultPath: selection[0]!.id + '.' + ext,
    filters: [{ name: 'Lcode', extensions: [ext] }],
  })
  if (path.canceled || !path.filePath) return
  if (extname(path.filePath).toLowerCase() !== '.' + ext) throw Error('扩展名应为 .' + ext)
  signal?.throwIfAborted()
  const data = await exchange.pack(selection, meta)
  signal?.throwIfAborted()
  try {
    await writeFile(path.filePath, data, { flag: 'wx' })
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') throw Error('文件已存在，请另选文件名')
    throw e
  }
  return '已导出 ' + basename(path.filePath) + ' · 发布者公钥指纹 ' + exchange.fingerprint(data)
}

export function installExchange(
  win: BrowserWindow,
  runtime: () => Promise<AgentRuntime>,
  notify: (id: string) => void,
) {
  let pending: { token: string; request: ExchangeRequest; plan: Plan; automations: string[]; until: number } | undefined
  let busy = false
  const owns = (e: Electron.IpcMainInvokeEvent) =>
    !win.isDestroyed() && e.sender === win.webContents && e.senderFrame === e.sender.mainFrame
  win.webContents.on('did-start-loading', () => {
    pending = undefined
  })
  ipcMain.handle('lcode:plugins.catalog', async (e): Promise<CenterCatalog> => {
    if (!owns(e)) throw Error('请求来源无效')
    const { plugins } = await runtime()
    const catalog = plugins.exchange.catalog()
    const active = plugins.inspect()
    const items = await Promise.all(
      plugins.list().map(async (p) => {
        const key = p.id + '@' + p.version
        let name = p.id,
          problem = ''
        if (p.contributes.studio)
          try {
            name = (await plugins.source(p)).manifest.name
          } catch (err) {
            problem = String(err)
          }
        return {
          id: p.id,
          version: p.version,
          name,
          problem,
          studio: !!p.contributes.studio,
          enabled: p.state === 'enabled',
          active: active.some((a) => a.id === p.id && a.version === p.version),
          owned: catalog.owned.includes(key),
          managed: catalog.groups.some((g) => g.current.refs.some((r) => r.id === p.id)),
        }
      }),
    )
    return { ...catalog, items }
  })
  ipcMain.handle(
    'lcode:plugins.exchange',
    async (e, req: CenterRequest, appearance?: UpdateAppearance): Promise<CenterResult> => {
      if (!owns(e) || busy) throw Error('请先完成当前插件操作')
      busy = true
      try {
        const { exchange } = (await runtime()).plugins
        const job = pending
        pending = undefined
        if (req.op === 'cancel') return {}
        if (req.op === 'apply') {
          if (!job || job.plan.issues.length || job.token !== req.token || Date.now() > job.until)
            throw Error('请重新检查插件包')
          const { plan, request, automations } = job
          const accept = verbs[plan.action]
          const body = [
            plan.receipt.name + ' · ' + plan.receipt.publisher,
            'SHA-256 · ' + plan.receipt.fingerprint,
            ...plan.rows.map((p) => p.id + '@' + p.version + ' · ' + (p.permissions.join('、') || '无需外部权限')),
            ...(plan.remove.length ? ['删除快照和该版本的配置、私有数据\n' + plan.remove.join('\n')] : []),
            ...(automations.length ? ['受影响的自动化 · ' + automations.join('、')] : []),
          ].join('\n')
          if (
            !(await showConfirmation(
              win,
              { title: accept + '插件？', body, accept },
              new AbortController().signal,
              appearance,
            ))
          )
            return { message: '已取消' }
          if (!owns(e) || JSON.stringify(automations) !== JSON.stringify(affected(plan)))
            throw Error('自动化已变化，请重新检查')
          const warnings = await exchange.apply(request, plan.seal)
          for (const r of plan.receipt.refs) notify(r.id)
          return { message: warnings.join(' · ') || accept + '完成' }
        }
        if (req.op === 'export') {
          const message = await savePackage(win, exchange, req.selection, req.meta)
          return message ? { message } : {}
        }
        let request: ExchangeRequest
        let extension
        if (req.op === 'open') {
          const file = await readPackage(win)
          if (!file) return {}
          extension = file.extension
          request = { action: 'import', bytes: file.bytes }
        } else if (req.op === 'choose') {
          if (
            !job ||
            job.token !== req.token ||
            job.request.action !== 'import' ||
            Date.now() > job.until ||
            !job.plan.options.some((o) => o.id === req.id && o.key === req.key && o.candidates.includes(req.provider))
          )
            throw Error('请选择兼容的服务提供方')
          const choices = job.request.choices ?? {}
          request = {
            ...job.request,
            choices: { ...choices, [req.id]: { ...choices[req.id], [req.key]: req.provider } },
          }
        } else if (req.op === 'manage' && ['remove', 'pause', 'resume', 'rollback'].includes(req.action)) {
          request = { action: req.action, group: req.group }
        } else throw Error('未知的插件操作')
        const plan = await exchange.inspect(request)
        if (extension !== undefined && extension !== '.' + (plan.rows.length > 1 ? multi : single))
          throw Error('文件扩展名与包类型不符')
        const token = randomUUID(),
          automations = affected(plan)
        if (!plan.issues.length || plan.options.length)
          pending = { request, plan, token, automations, until: Date.now() + 600000 }
        return { review: { ...plan, token, automations } }
      } finally {
        busy = false
      }
    },
  )
}
