import type { PluginManifest, StudioContract, StudioRequirement, ServiceShape } from '@lcode/plugin-manifest'
import { values } from './studio-vm.ts'

export const keyOf = (c: Pick<StudioContract, 'service' | 'method'>) => c.service + '/' + c.method

function equalShape(a: ServiceShape, b: ServiceShape) {
  return Object.keys(a).length === Object.keys(b).length && Object.keys(a).every(key => a[key] === b[key])
}

export function validatePayload(shape: ServiceShape, data: unknown, direction: string) {
  const result = values(data)
  if (Object.keys(result).length !== Object.keys(shape).length ||
      Object.entries(shape).some(([key, kind]) => typeof result[key] !== kind))
    throw Error('服务' + direction + '与契约不匹配')
  return result
}

export type ServiceNode = { manifest: PluginManifest; data: { bindings?: Record<string, string> } }
type Edge<T> = { spec: StudioRequirement; candidates: string[]; target?: T; error?: string; selected: string }

/** 绑定只在活跃版本之间解析。每次运行固定一张图，运行中停用不能偷偷换用另一提供方。 */
export class ServiceGraph<T extends ServiceNode> {
  private edges = new Map<T, Map<string, Edge<T>>>()
  constructor(active: T[]) {
    for (const node of active) {
      const edges = new Map<string, Edge<T>>()
      this.edges.set(node, edges)
      for (const spec of node.manifest.contributes.studio!.requires ?? []) {
        const key = keyOf(spec)
        const selected = spec.provider ?? node.data.bindings?.[key] ?? ''
        const named = active.filter(p => p.manifest.contributes.studio!.provides?.some(c => keyOf(c) === key))
        const compatible = named.filter(p => p.manifest.contributes.studio!.provides!.some(c =>
          keyOf(c) === key && c.version === spec.version && c.mode === spec.mode &&
          equalShape(c.input, spec.input) && equalShape(c.output, spec.output)))
        const options = compatible.filter(p => !selected || p.manifest.id === selected)
        const edge: Edge<T> = { spec, selected, candidates: compatible.map(p => p.manifest.id).sort() }
        if (options.length === 1) edge.target = options[0]!
        else edge.error = options.length > 1 ? '有多个提供方，请在设置中选择'
          : named.some(n => !selected || n.manifest.id === selected) ? '服务版本或契约不兼容' : '缺少提供方' + (selected ? ' ' + selected : '')
        edges.set(key, edge)
      }
    }
  }

  inspect(node: T) {
    const studio = node.manifest.contributes.studio!
    return {
      provides: (studio.provides ?? []).map(c => keyOf(c) + '@' + c.version),
      requires: [...this.edges.get(node)!.values()].map(edge => ({
        key: keyOf(edge.spec), version: edge.spec.version, optional: !!edge.spec.optional, fixed: !!edge.spec.provider,
        selected: edge.selected, candidates: edge.candidates, provider: edge.target?.manifest.id ?? '',
        error: edge.error ?? this.diagnose(edge.target!, [node]),
      })),
    }
  }

  diagnose(node: T, path: T[] = []): string {
    if (path.includes(node)) return '循环依赖 ' + [...path, node].map(p => p.manifest.id).join(' → ')
    if (path.length > 4) return '服务调用超过 4 层'
    for (const [key, edge] of this.edges.get(node)!) {
      if (edge.spec.optional) continue
      const issue = edge.error ?? this.diagnose(edge.target!, [...path, node])
      if (issue) return key + ' · ' + issue
    }
    return ''
  }

  resolve(path: T[], key: string) {
    const edge = this.edges.get(path.at(-1)!)!.get(key)
    if (!edge) throw Error('未声明服务依赖 · ' + key)
    if (!edge.target) {
      if (edge.spec.optional && edge.error?.startsWith('缺少提供方')) return undefined
      throw Error(key + ' · ' + edge.error)
    }
    const issue = this.diagnose(edge.target, path)
    if (issue) throw Error(issue)
    return { provider: edge.target, spec: edge.spec }
  }
}
