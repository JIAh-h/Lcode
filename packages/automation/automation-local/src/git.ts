import { lstat, readFile, readdir, realpath } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { log, statusMatrix } from 'isomorphic-git'
import { normalizePath } from '@lcode/util'

/** 只读工作树和 Git 对象。禁止 Git 配置启动外部过滤器、读取链接目标或刷新索引。 */
export async function readGit(workspace: string, commits: boolean, signal: AbortSignal) {
  const dir = normalizePath(await realpath(workspace))
  let remaining = 96 * 1024 * 1024
  let visits = 100000
  let failure: Error | undefined
  const deny = () => { throw (failure = Error('Git 工作区越界、链接或读取量超限')) }
  const inside = (path: string) => {
    const rel = relative(dir, path)
    if (isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep)) deny()
  }
  async function inspect(path: string) {
    signal.throwIfAborted()
    if (--visits < 0) deny()
    inside(resolve(path))
    const info = await lstat(path)
    if (info.isSymbolicLink() || (!info.isDirectory() && (!info.isFile() || info.nlink !== 1))) deny()
    inside(await realpath(path))
    return info
  }
  const fs = { promises: {
    stat: inspect, lstat: inspect,
    async readFile(path: string, opts?: BufferEncoding) {
      if (!path) throw Error('缺少路径')
      const info = await inspect(path)
      if (!info.isFile() || (remaining -= info.size) < 0) deny()
      return readFile(path, opts)
    },
    async readdir(path: string) { await inspect(path); return readdir(path) },
    readlink: deny, symlink: deny, mkdir: deny, writeFile: deny, unlink: deny, rmdir: deny,
  } }
  if (!(await inspect(resolve(dir, '.git'))).isDirectory()) throw Error('需要本地 Git 仓库')
  if (commits) {
    const since = new Date()
    since.setHours(0, 0, 0, 0)
    const list = await log({ fs, dir, since, depth: 40 })
    if (failure) throw failure
    return { count: list.length, summary: list.map(x => x.oid.slice(0, 8) + ' ' + x.commit.message.split('\n')[0]).join('\n').slice(0, 4096) }
  }
  const rows = await statusMatrix({ fs, dir, refresh: false })
  if (failure) throw failure
  signal.throwIfAborted()
  const files = rows.filter(([, head, work, index]) => head !== work || work !== index)
  const summary = files.slice(0, 80).map(([path, head, work, index]) => {
    const kind = work === 0 ? 'deleted' : head === 0 ? index === 0 ? 'untracked' : 'added' : 'modified'
    return kind + ' ' + JSON.stringify(path)
  }).join('\n')
  return { count: files.length, summary: summary.slice(0, 8192) }
}
