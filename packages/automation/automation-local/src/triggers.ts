import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, relative, resolve } from 'node:path'
import { normalizePath } from '@lcode/util'
import type { Draft, Rule } from '@lcode/automation'

function file(root: string, path: string) {
  const name = normalizePath(resolve(root, path))
  if (!existsSync(name)) return
  const rel = relative(realpathSync(root), realpathSync(name))
  if (isAbsolute(rel) || rel.startsWith('..') || lstatSync(name).isSymbolicLink())
    throw Error('事件路径超出工作区')
  const info = statSync(name)
  if (!info.isFile() || info.nlink !== 1) throw Error('事件目标须为普通文件')
  return { name, info }
}

function ref(root: string, path: string, max = 1024) {
  const f = file(root, '.git/' + path)
  if (!f) return ''
  if (f.info.size > max) throw Error('Git 引用过大')
  return readFileSync(f.name, 'utf8').trim()
}

export function sample(d: Draft, rules: Map<string, Rule>): string {
  const { trigger: t, workspace: root } = d
  if (t.kind === 'after') {
    const parent = rules.get(t.rule)
    if (!parent || parent.workspace !== normalizePath(root)) throw Error('只能选择同一项目内已有的任务')
    return parent.last?.status === 'completed' ? parent.last.id : ''
  }
  if (t.kind === 'file') {
    const f = file(root, t.path)
    return f ? [f.info.ino, f.info.size, f.info.mtimeMs, f.info.ctimeMs].join('/') : 'absent'
  }
  if (t.kind !== 'commit') return ''
  let sha = ref(root, 'HEAD')
  if (!sha) throw Error('请使用包含 .git 目录的项目')
  if (sha.startsWith('ref: ')) {
    const branch = sha.slice(5)
    if (!/^refs\/heads\/[\w./-]+$/.test(branch) || branch.includes('..')) throw Error('无法监视此 Git 分支')
    sha = ref(root, branch) || ref(root, 'packed-refs', 1024 * 1024).split('\n')
      .find(line => line.endsWith(' ' + branch))?.split(' ')[0] || ''
  }
  if (sha && !/^([a-f\d]{40}|[a-f\d]{64})$/i.test(sha)) throw Error('无效的 Git 引用')
  return sha
}
