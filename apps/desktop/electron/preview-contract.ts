/** Viewer descriptions are data, never plugin code or a request to launch a program. */
export type Viewer = 'html' | 'image' | 'svg' | 'markdown' | 'text'
export type ViewerRule = {
  readonly viewer: Viewer
  readonly extensions: readonly string[]
  readonly maxBytes: number
  readonly capabilities: readonly ('source' | 'zoom' | 'inline-script')[]
  readonly access: 'selected-file'
}
const textRule: ViewerRule = {
  viewer: 'text',
  extensions: [],
  maxBytes: 256 * 1024,
  access: 'selected-file',
  capabilities: ['source'],
}
const documentRule = { ...textRule, maxBytes: 2 * 1024 * 1024 }
// Only the host supplies rules. There is no external renderer entry point or file-system callback.
export const viewers: readonly ViewerRule[] = [
  { ...documentRule, viewer: 'html', extensions: ['html', 'htm'], capabilities: ['source', 'inline-script'] },
  { ...documentRule, viewer: 'svg', extensions: ['svg'], capabilities: ['source', 'zoom'] },
  {
    ...documentRule,
    viewer: 'image',
    extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif'],
    maxBytes: 12 * 1024 * 1024,
    capabilities: ['zoom'],
  },
  { ...documentRule, viewer: 'markdown', extensions: ['md', 'mdown', 'markdown'] },
]
export function viewerRule(file: string, rules = viewers): ViewerRule {
  const ext = /\.([^.\\/]+)$/.exec(file)?.[1]?.toLowerCase() ?? ''
  return rules.find((rule) => rule.extensions.includes(ext)) ?? textRule
}
export function viewerFor(file: string): Viewer {
  return viewerRule(file).viewer
}

export type PreviewRef = { sessionId: string; path: string; grant?: string; seq?: number }
export type PreviewDocument = {
  path: string
  viewer: Viewer
  content: string
  version: string
  size: number
  truncated: boolean
  canRun: boolean
}
export type PreviewBounds = { x: number; y: number; width: number; height: number; top: number; bottom: number }
export type PreviewMount = { id: string; file: PreviewRef; version: string }
export type PreviewStatus = { id: string; state: 'ready' | 'error' | 'blocked' | 'failed' | 'changed' | 'input' }
