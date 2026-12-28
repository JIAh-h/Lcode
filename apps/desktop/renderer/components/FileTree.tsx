import { useContext, useEffect, useMemo, useState } from 'react'
import { OpenFileContext } from '../store/previewDesk.ts'
import type { ReactNode } from 'react'
import { t } from '../i18n/index.ts'
import { buildFileTree, collectDirectoryMarks, countFiles, type FileTreeNode } from '../utils/file-tree.ts'
import { workspaceInfoBridge, type GitFileKind } from '../store/sessionBridge.ts'

export interface FileMarker {
  readonly kind: GitFileKind
  readonly label: string
}

interface FileTreeProps {
  readonly workspace: string
  readonly markers: ReadonlyMap<string, FileMarker>
  /** 回合结束 / 写入类工具调用后自增，触发重新拉取目录清单 */
  readonly epoch: number
}

/** 与消息卡片共用文件标签，目录仍遵守 Git 排除规则。 */
export function FileTree({ workspace, markers, epoch }: FileTreeProps) {
  const openFile = useContext(OpenFileContext)
  const [nodes, setNodes] = useState<readonly FileTreeNode[] | null>(null)
  const [total, setTotal] = useState(0)
  const [truncated, setTruncated] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [localEpoch, setLocalEpoch] = useState(0)
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set())

  useEffect(() => {
    const bridge = workspaceInfoBridge()
    if (bridge === undefined) return
    let alive = true
    setBusy(true)
    setError(null)
    void bridge
      .tree(workspace)
      .then((result) => {
        if (!alive) return
        const built = buildFileTree(result.entries)
        setNodes(built)
        setTotal(countFiles(built))
        setTruncated(result.truncated)
      })
      .catch((cause: unknown) => {
        if (!alive) return
        setNodes(null)
        setError(cause instanceof Error ? cause.message : t('读取文件树失败'))
      })
      .finally(() => {
        if (alive) setBusy(false)
      })
    return () => {
      alive = false
    }
  }, [workspace, epoch, localEpoch])

  // 换工作区后旧的展开/选中状态没有意义
  useEffect(() => {
    setExpanded(new Set())
  }, [workspace])

  const toggleDir = (path: string): void => {
    setExpanded((current) => {
      const next = new Set(current)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return next
    })
  }

  // 目录本身没有 Git 状态，由子孙文件聚合出来，否则看不出改动埋在哪个目录
  const dirMarks = useMemo(
    () => collectDirectoryMarks([...markers].map(([path, marker]) => [path, marker.kind] as const)),
    [markers],
  )

  const rows: ReactNode[] = []
  const renderLevel = (level: readonly FileTreeNode[], depth: number): void => {
    for (const node of level) {
      const open = node.dir && expanded.has(node.path)
      const marker = node.dir ? undefined : markers.get(node.path)
      const dirKind = node.dir ? dirMarks.get(node.path) : undefined
      rows.push(
        <div
          key={node.path}
          className={'ftrow' + (node.dir ? ' dir' : '') + (open ? ' on' : '')}
          style={{ paddingLeft: 6 + depth * 12 }}
          role="button"
          tabIndex={0}
          title={node.path}
          aria-expanded={node.dir ? open : undefined}
          onClick={() => (node.dir ? toggleDir(node.path) : openFile?.(node.path))}
          onKeyDown={(event) => {
            if (event.key !== 'Enter' && event.key !== ' ') return
            event.preventDefault()
            if (node.dir) toggleDir(node.path)
            else openFile?.(node.path)
          }}
        >
          <span className="ftchev" aria-hidden="true">{node.dir ? (open ? '▾' : '▸') : ''}</span>
          <span className="ftname">{node.name}</span>
          {marker === undefined ? null : <span className={`ftmark ${marker.kind}`}>{marker.label}</span>}
          {dirKind === undefined ? null : (
            <span className="ftdotslot"><span className={`ftdot ${dirKind}`} /></span>
          )}
        </div>,
      )
      if (node.dir) {
        if (open) renderLevel(node.children, depth + 1)
      }
    }
  }
  if (nodes !== null) renderLevel(nodes, 0)

  return (
    <>
      <div className="rscope">
        <span className="chip">{t('工作区')}</span>
        <span className="fws mono" title={workspace}>{workspace}</span>
        <button className="mini gitrefresh" disabled={busy} onClick={() => setLocalEpoch((n) => n + 1)}>
          {busy ? t('刷新中…') : t('刷新')}
        </button>
      </div>
      {error !== null ? (
        <div className="pickhint ftnote-error">{error}</div>
      ) : nodes === null ? (
        <div className="pickhint">{t('正在读取文件树…')}</div>
      ) : nodes.length === 0 ? (
        <div className="pickhint">{t('工作区里没有可显示的文件')}</div>
      ) : (
        <>
          <div className="ftree">{rows}</div>
          <div className="ftfoot">
            {t('{n} 个文件', { n: total })}
            {truncated ? ` · ${t('文件过多，只显示前 {n} 个', { n: total })}` : ''}
          </div>
        </>
      )}
    </>
  )
}
