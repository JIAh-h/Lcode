import type { ToolDefinition } from '@lcode/tools'
export { createPluginExportTool, type OfferPluginExport } from './export.ts'
export { studioTools } from './actions.ts'

/**
 * 让模型能把**自己刚写的插件**真正装上（docs/30 §6）。
 *
 * ## 为什么必须有这个工具
 *
 * 创造模式让模型具备"造插件"的能力，但造出来的东西要能被应用识别，
 * 必须走安装器：校验 manifest/入口、复制快照、登记到 `plugins` 表。
 * 只把文件 write 进 `~/.lcode/plugins/` 是**无效**的——没有登记记录，
 * 应用不加载，而用户会以为装好了。
 *
 * 之前的实测就是这样：模型造完插件后说"我无法写入磁盘"，或者写进去了
 * 但界面上什么都没有。根因不是权限，是**缺这个入口**。
 *
 * ## 为什么安装在"源目录"而不是直接写目标目录
 *
 * 安装器会 `snapshotDirectory(source → staging)` 做一次快照并算哈希，
 * 所以源目录可以是任意位置（工作区里的一个文件夹、临时目录都行）。
 * 这样模型的工作流是自然的：**在普通目录里写代码 → 调这个工具安装**，
 * 而不是去猜 `~/.lcode/plugins/<id>/<version>/` 这种内部布局。
 */
export interface PluginInstallDeps {
  /** 安装并返回结果；由 runtime 注入，内部走 registry.install */
  readonly install: (path: string) => Promise<{ readonly id: string; readonly version: string; readonly hash: string }>
  readonly offerActivation?: (ref: { id: string; version: string; hash: string }) => Promise<boolean>
  readonly resolvePath: (sessionId: string | undefined, path: string) => string
}

export function createPluginInstallTool(deps: PluginInstallDeps): ToolDefinition {
  return {
    name: 'plugin_install',
    description:
      '把**已经写好**的插件目录安装进 Lcode，使其可被启用与加载。\n' +
      '插件目录必须包含 `lcode.json`（清单）、`package.json`（含 "type": "module"）与清单里 `entry` 指向的入口文件。\n' +
      '安装会校验这些文件并复制一份快照——**直接往 `~/.lcode/plugins/` 里写文件是无效的**，必须经过本工具。\n' +
      'SDK 2 可在用户确认后启用。旧版需用户在设置中手动启用。',
    card: 'generic',
    timeoutMs: 60_000,
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: '插件目录的路径（相对会话工作区，或绝对路径）',
        },
        activate: {
          type: 'boolean',
          description: '安装后请求用户确认启用（默认 true）',
        },
      },
      required: ['path'],
    },
    describeAction: (parsed) => {
      const p = parsed as { path?: string }
      return { summary: `安装插件：${p.path ?? ''}`, paths: p.path ? [{ path: p.path, mode: 'read' }] : [] }
    },
    execute: async (call, opts) => {
      const p = call.parsed as { path?: unknown; activate?: unknown }
      const raw = typeof p.path === 'string' ? p.path.trim() : ''
      if (raw === '') {
        throw Error('path 不能为空')
      }
      // 相对路径按会话工作区解析；无工作区就按 home 解析（模型可能写在 home 下的临时目录）
      const sessionId = typeof opts.scope === 'object' && opts.scope !== null
        ? (opts.scope as { readonly sessionId?: unknown }).sessionId
        : undefined
      const resolved = deps.resolvePath(typeof sessionId === 'string' ? sessionId : undefined, raw)

      const result = await deps.install(resolved)
      const enabled = p.activate !== false && await deps.offerActivation?.(result) === true
      return {
        installed: { id: result.id, version: result.version },
        path: resolved,
        enabled,
        next: enabled ? '已启用。请验证实际界面与操作。' : '已安装，尚未启用。可在设置的插件页预览并启用。',
      }
    },
  }
}

export { createPluginVerifyTool, type PluginVerifyDeps, type VerifyChecks } from './verify.ts'
export { createVerifySandbox, type VerifySandbox } from './sandbox.ts'
