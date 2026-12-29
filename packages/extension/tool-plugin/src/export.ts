import type { ToolDefinition } from '@lcode/tools'

export type ShareDraft = {
  selection: { id: string; version: string }[]
  name: string
  publisher: string
  description: string
}
export type OfferPluginExport = (draft: ShareDraft, signal: AbortSignal) => Promise<string | undefined>

/** The model can request a review. The desktop host alone collects consent and the save location. */
export function createPluginExportTool(identityFolder: string, offer: OfferPluginExport): ToolDefinition {
  return {
    name: 'plugin_export',
    card: 'generic',
    timeoutMs: 180000,
    description:
      '仅在用户要求分享或导出时使用。选择已安装的本地 SDK 2 版本，用户确认签名并选择保存位置。不得猜测发布者或声称已上传。',
    inputSchema: {
      type: 'object',
      required: ['selection', 'publisher', 'name'],
      properties: {
        selection: {
          type: 'array',
          maxItems: 16,
          items: {
            type: 'object',
            required: ['id', 'version'],
            properties: { id: { type: 'string' }, version: { type: 'string' } },
          },
        },
        publisher: { type: 'string' },
        name: { type: 'string' },
        description: { type: 'string' },
      },
    },
    describeAction: () => ({
      summary: '使用本机签名身份导出插件，文件由用户另行选择',
      paths: [{ path: identityFolder, mode: 'write' }],
    }),
    async execute(call, opts) {
      const { selection, name, publisher, description = '' } = call.parsed as ShareDraft
      if (
        !Array.isArray(selection) ||
        !selection.length ||
        selection.length > 16 ||
        selection.some(
          (p) =>
            typeof p?.id !== 'string' || typeof p.version !== 'string' || p.id.length > 100 || p.version.length > 30,
        ) ||
        ![name, publisher, description].every((x) => typeof x === 'string' && !/[\x00-\x1f]/.test(x)) ||
        !name.trim() ||
        !publisher.trim() ||
        name.length > 80 ||
        publisher.length > 80 ||
        description.length > 400
      )
        throw Error('请核对插件版本、名称、发布者与简介')
      const result = await offer(
        { selection: selection.map(({ id, version }) => ({ id, version })), name, publisher, description },
        opts.signal,
      )
      return result ? { exported: true, result } : { exported: false, reason: '未保存' }
    },
  }
}
