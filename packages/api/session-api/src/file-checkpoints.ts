import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { lstat, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import type { SessionEvent, SessionService } from '@lcode/session'
import { ERROR_CODES, LcodeErrorImpl, normalizePath, nowEpochMs } from '@lcode/util'

const FORMAT_VERSION = 1
const DEFAULT_MAX_FILE_BYTES = 1_000_000

export interface FileCheckpointSkipped {
  readonly path: string
  readonly reason: 'missing' | 'binary' | 'too-large' | 'symlink' | 'unreadable'
}

interface CheckpointChange {
  readonly path: string
  /** 只有成功的独占创建才允许 null。缺失字段表示不可自动恢复。 */
  readonly before?: string | null
  readonly after?: string
}

interface RecordedMutation {
  readonly sessionId: string
  readonly session: SessionService
  readonly workspaceRoot: string
  readonly callId: string
  readonly path: string
  readonly before: string | null
  readonly afterHash: string
}

export interface FileCheckpoint {
  readonly checkpointId: string
  readonly sessionId: string
  readonly workspaceRoot: string
  readonly turn: number
  readonly endSeq: number
  readonly createdAt: number
  readonly files: readonly { readonly path: string; readonly blob: string; readonly bytes: number }[]
  readonly trackedPaths: readonly string[]
  /** 本轮实际触及的路径。旧版检查点缺少此字段。 */
  readonly changes?: readonly CheckpointChange[]
  readonly partial: boolean
  readonly skipped: readonly FileCheckpointSkipped[]
}

export interface FileCheckpointRestoreInput {
  /** 编辑重发只撤销被选中的这一轮，包括没有上一个检查点的第一轮。 */
  readonly undoTurn?: boolean
  readonly affectedPaths?: readonly string[]
  /** 预检全部通过后、修改文件前提交会话撤回标记。回调失败时不动工作区。 */
  readonly beforeApply?: () => Promise<void>
  readonly sessionId: string
  readonly workspaceRoot: string
  readonly session: SessionService
  readonly checkpointId: string
  /**
   * 尽力回退：目标检查点不完整时不再整笔拒绝，而是回退能回退的那些文件，
   * 并把**碰不得**的路径原样留在磁盘上、如实报给调用方（见返回值的 `unrestoredPaths`）。
   *
   * 为什么需要它：编辑后重发要"把这一轮撤销干净"，但二进制/超大/符号链接文件
   * 从来没有备份。此时**什么都不动**远好过把它们删掉——删了就是真的丢数据，
   * 保留无法证明安全的路径并通知用户。
   */
  readonly allowPartial?: boolean | undefined
}

export interface FileCheckpointRestoreResult {
  readonly restoredPaths: readonly string[]
  readonly removedPaths: readonly string[]
  /** 无法回退、因此**未被触碰**的路径 */
  readonly unrestoredPaths: readonly string[]
}

export interface FileCheckpointService {
  recordChange(input: RecordedMutation): Promise<void>
  capture(input: { readonly sessionId: string; readonly workspaceRoot: string; readonly session: SessionService; readonly turn: number; readonly endSeq: number }): Promise<FileCheckpoint>
  list(sessionId: string): Promise<readonly FileCheckpoint[]>
  restore(input: FileCheckpointRestoreInput): Promise<FileCheckpointRestoreResult>
  /**
   * 丢弃落在 `fromSeq` 及之后的检查点（编辑后重发会隐藏一轮，它的快照不能再参与
   * "最新状态"的计算——否则下一次 capture 会把已经撤回的改动当成基线继承下来）。
   */
  discardFrom(sessionId: string, fromSeq: number): Promise<number>
}

export interface LocalFileCheckpointOptions {
  readonly home: string
  readonly maxFileBytes?: number | undefined
  readonly now?: (() => number) | undefined
}

/**
 * P6-01 文件检查点。
 *
 * 它只追踪本轮成功 `write/edit` 的工具结果，绝不扫盘或猜测用户手改的文件。每个
 * manifest 区分历史跟踪路径和本轮实际变更。未跟踪过的文件也可能早已存在。
 */
export class LocalFileCheckpointService implements FileCheckpointService {
  private readonly maxFileBytes: number
  private readonly now: () => number

  constructor(private readonly options: LocalFileCheckpointOptions) {
    this.maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES
    this.now = options.now ?? nowEpochMs
  }

  async recordChange(input: RecordedMutation): Promise<void> {
    assertSessionId(input.sessionId)
    const workspace = absolute(input.workspaceRoot)
    const path = mapWorkspacePath(workspace, realWorkspaceRoot(workspace), absolute(input.path))
    if (!inside(workspace, path) || !validHash(input.afterHash)) return
    let before: string | null = null
    if (input.before !== null) {
      // Provider 以 UTF-8 读取。出现替换字符时无法证明原字节，宁可不自动回退。
      if (input.before.includes('\uFFFD') || Buffer.byteLength(input.before) > this.maxFileBytes) return
      const bytes = Buffer.from(input.before)
      if (!isUtf8Text(bytes)) return
      try {
        before = await this.saveBlob(input.sessionId, bytes)
      } catch {
        // 写操作已成功。缺少备份时让本轮检查点标记不可恢复，避免模型重试写入。
        return
      }
    }
    input.session.append({ type: 'checkpoint/change', data: { callId: input.callId, path, before, after: input.afterHash } })
  }

  async capture(input: { readonly sessionId: string; readonly workspaceRoot: string; readonly session: SessionService; readonly turn: number; readonly endSeq: number }): Promise<FileCheckpoint> {
    assertSessionId(input.sessionId)
    const workspaceRoot = absolute(input.workspaceRoot)
    const checkpointId = `turn-${input.turn}-seq-${input.endSeq}`
    const previous = await this.latest(input.sessionId)
    const files = new Map(previous?.files.map((file) => [file.path, file]) ?? [])
    const tracked = new Set(previous?.trackedPaths ?? [])
    const skipped: FileCheckpointSkipped[] = []

    const realRoot = realWorkspaceRoot(workspaceRoot)
    const changes: CheckpointChange[] = []
    const turnChanges = collectChanges(input.session.events(), input.turn, workspaceRoot, realRoot)
    for (const change of turnChanges) {
      const { path } = change
      tracked.add(path)
      const snapshot = await this.snapshotFile(input.sessionId, path)
      changes.push(snapshot.kind === 'file' && change.after === snapshot.file.blob ? change : { path })
      if (snapshot.kind === 'file') files.set(path, snapshot.file)
      else if (snapshot.kind === 'missing') files.delete(path)
      else skipped.push({ path, reason: snapshot.reason })
    }

    const checkpoint: FileCheckpoint = {
      checkpointId,
      sessionId: input.sessionId,
      workspaceRoot,
      turn: input.turn,
      endSeq: input.endSeq,
      createdAt: this.now(),
      files: [...files.values()].sort(byPath),
      trackedPaths: [...tracked].sort(),
      changes,
      partial: skipped.length > 0,
      skipped: skipped.sort(byPath),
    }
    await this.writeManifest(checkpoint)
    return checkpoint
  }

  async list(sessionId: string): Promise<readonly FileCheckpoint[]> {
    assertSessionId(sessionId)
    const directory = manifestsRoot(this.options.home, sessionId)
    let names: readonly string[]
    try {
      names = await readdir(directory)
    } catch (cause) {
      if (isMissing(cause)) return []
      throw checkpointIo('无法读取检查点目录', cause)
    }
    const checkpoints: FileCheckpoint[] = []
    for (const name of names.filter((entry) => entry.endsWith('.json')).sort()) {
      checkpoints.push(await this.readManifest(sessionId, name.slice(0, -'.json'.length)))
    }
    return checkpoints.sort((left, right) => left.endSeq - right.endSeq)
  }

  async restore(input: FileCheckpointRestoreInput): Promise<FileCheckpointRestoreResult> {
    assertSessionId(input.sessionId)
    assertCheckpointId(input.checkpointId)
    const checkpoint = await this.readManifest(input.sessionId, input.checkpointId)
    const workspaceRoot = absolute(input.workspaceRoot)
    if (workspaceRoot !== checkpoint.workspaceRoot) {
      throw conflict('检查点属于另一个工作区，已拒绝恢复。')
    }
    if (checkpoint.partial && input.allowPartial !== true) {
      throw conflict('该检查点含二进制、大文件、符号链接或不可读文件，无法保证完整恢复。')
    }

    const later = input.undoTurn ? [checkpoint] : (await this.list(input.sessionId)).filter(item => item.endSeq > checkpoint.endSeq)
    const plan = new Map<string, CheckpointChange>()
    for (const item of later) {
      if (item.workspaceRoot !== workspaceRoot) throw conflict('检查点工作区不一致。')
      // 老版本没有改前内容和独占创建证据，任何缺失都不能解释为新建。
      for (const change of item.changes ?? item.trackedPaths.map(path => ({ path }))) mergeChange(plan, change)
    }

    const restoredPaths: string[] = []
    const removedPaths: string[] = []
    const unrestoredPaths: string[] = []
    if (later.length === 0) {
      // 用户显式恢复最新快照，只有手动改动时也要报告冲突。
      for (const file of checkpoint.files) {
        if (!inside(workspaceRoot, file.path) || !(await this.matches(workspaceRoot, file.path, file.blob))) {
          unrestoredPaths.push(file.path)
        }
      }
    }
    const realRoot = realWorkspaceRoot(workspaceRoot)
    for (const path of input.affectedPaths ?? []) {
      const mapped = mapWorkspacePath(workspaceRoot, realRoot, absolute(path))
      if (!plan.has(mapped)) plan.set(mapped, { path: mapped })
    }
    const ready = new Map<string, { before: Buffer | null; after: string }>()
    for (const { path, before, after } of [...plan.values()].sort(byPath)) {
      if (!inside(workspaceRoot, path) || before === undefined || after === undefined || !(await this.matches(workspaceRoot, path, after))) {
        unrestoredPaths.push(path)
        continue
      }
      if (before === after) continue
      const bytes = before === null ? null : await this.readBlob(input.sessionId, before)
      if (bytes !== null && digest(bytes) !== before) throw conflict(`检查点文件校验失败：${path}`)
      ready.set(path, { before: bytes, after })
    }
    if (unrestoredPaths.length && !input.allowPartial) {
      throw conflict(`文件已被外部修改或缺少改前备份，未执行恢复。请检查 ${unrestoredPaths.slice(0, 3).join('、')}`)
    }
    await input.beforeApply?.()

    for (const [path, { before, after }] of ready) {
      // 再次检查，缩小预检后到实际写盘之间的窗口。无法核实时保留文件。
      if (!(await this.matches(workspaceRoot, path, after))) {
        unrestoredPaths.push(path)
        continue
      }
      try {
        if (before === null) {
          await rm(path)
          removedPaths.push(path)
        } else {
          await writeFile(path, before)
          restoredPaths.push(path)
        }
      } catch {
        unrestoredPaths.push(path)
      }
    }
    input.session.append({
      type: 'checkpoint/restored',
      data: {
        checkpointId: checkpoint.checkpointId,
        restoredPaths,
        removedPaths,
        ...(unrestoredPaths.length === 0 ? {} : { unrestoredPaths }),
      },
    })
    return { restoredPaths, removedPaths, unrestoredPaths }
  }

  async discardFrom(sessionId: string, fromSeq: number): Promise<number> {
    assertSessionId(sessionId)
    const all = await this.list(sessionId)
    let removed = 0
    for (const checkpoint of all) {
      if (checkpoint.endSeq < fromSeq) continue
      await rm(manifestPath(this.options.home, sessionId, checkpoint.checkpointId), { force: true })
      removed += 1
    }
    return removed
  }

  private async latest(sessionId: string): Promise<FileCheckpoint | undefined> {
    const all = await this.list(sessionId)
    return all.at(-1)
  }

  private async matches(root: string, path: string, expected: string): Promise<boolean> {
    try {
      await assertSafeDestination(root, path)
      const info = await lstat(path)
      if (!info.isFile() || info.nlink !== 1 || info.size > this.maxFileBytes) return false
      return digest(await readFile(path)) === expected
    } catch {
      return false
    }
  }
  private async snapshotFile(sessionId: string, path: string): Promise<{ readonly kind: 'file'; readonly file: FileCheckpoint['files'][number] } | { readonly kind: 'missing' } | { readonly kind: 'skipped'; readonly reason: FileCheckpointSkipped['reason'] }> {
    let info: Awaited<ReturnType<typeof lstat>>
    try {
      info = await lstat(path)
    } catch (cause) {
      return isMissing(cause) ? { kind: 'missing' } : { kind: 'skipped', reason: 'unreadable' }
    }
    if (info.isSymbolicLink()) return { kind: 'skipped', reason: 'symlink' }
    if (!info.isFile()) return { kind: 'skipped', reason: 'unreadable' }
    if (info.size > this.maxFileBytes) return { kind: 'skipped', reason: 'too-large' }
    let bytes: Buffer
    try {
      bytes = await readFile(path)
    } catch {
      return { kind: 'skipped', reason: 'unreadable' }
    }
    if (!isUtf8Text(bytes)) return { kind: 'skipped', reason: 'binary' }
    const blob = await this.saveBlob(sessionId, bytes)
    return { kind: 'file', file: { path, blob, bytes: bytes.length } }
  }

  private async saveBlob(sessionId: string, bytes: Buffer): Promise<string> {
    const blob = digest(bytes)
    const target = join(blobsRoot(this.options.home, sessionId), `${blob}.utf8`)
    await mkdir(dirname(target), { recursive: true })
    try {
      await lstat(target)
    } catch (cause) {
      if (!isMissing(cause)) throw checkpointIo('无法读取检查点 blob', cause)
      await atomicWrite(target, bytes)
    }
    return blob
  }

  private async writeManifest(checkpoint: FileCheckpoint): Promise<void> {
    const target = manifestPath(this.options.home, checkpoint.sessionId, checkpoint.checkpointId)
    await mkdir(dirname(target), { recursive: true })
    await atomicWrite(target, Buffer.from(JSON.stringify({ version: FORMAT_VERSION, ...checkpoint }), 'utf8'))
  }

  private async readManifest(sessionId: string, checkpointId: string): Promise<FileCheckpoint> {
    assertCheckpointId(checkpointId)
    let raw: unknown
    try {
      raw = JSON.parse(await readFile(manifestPath(this.options.home, sessionId, checkpointId), 'utf8')) as unknown
    } catch (cause) {
      if (isMissing(cause)) throw notFound(`找不到检查点：${checkpointId}`)
      throw checkpointIo(`无法读取检查点：${checkpointId}`, cause)
    }
    return parseManifest(raw, sessionId, checkpointId)
  }

  private async readBlob(sessionId: string, blob: string): Promise<Buffer> {
    if (!/^[a-f0-9]{64}$/.test(blob)) throw conflict('检查点 blob 标识非法。')
    try {
      return await readFile(join(blobsRoot(this.options.home, sessionId), `${blob}.utf8`))
    } catch (cause) {
      throw checkpointIo(`检查点 blob 不存在：${blob}`, cause)
    }
  }
}

export function createLocalFileCheckpointService(options: LocalFileCheckpointOptions): FileCheckpointService {
  return new LocalFileCheckpointService(options)
}

/** 连续写入必须首尾相接。中间夹有外部修改时，整条路径都不自动撤销。 */
function mergeChange(plan: Map<string, CheckpointChange>, next: CheckpointChange): void {
  const previous = plan.get(next.path)
  if (!previous) plan.set(next.path, next)
  else if (previous.before !== undefined && previous.after !== undefined && previous.after === next.before && next.after !== undefined) {
    plan.set(next.path, { path: next.path, before: previous.before, after: next.after })
  } else plan.set(next.path, { path: next.path })
}

function mapWorkspacePath(root: string, realRoot: string, path: string): string {
  // 只映射根目录的 Windows 短名，保留子目录的符号链接检查。
  return root !== realRoot && inside(realRoot, path) ? absolute(resolve(root, relative(realRoot, path))) : path
}

function collectChanges(events: readonly SessionEvent[], turn: number, root: string, realRoot: string): CheckpointChange[] {
  const calls = new Map<string, string>()
  const proofs = new Map<string, CheckpointChange>()
  const changes = new Map<string, CheckpointChange>()
  for (const event of events) {
    if (event.type === 'tool/call' && event.data.turn === turn) {
      calls.set(event.data.callId, event.data.name)
      proofs.delete(event.data.callId)
    }
    if (event.type === 'checkpoint/change' && calls.has(event.data.callId)) proofs.set(event.data.callId, event.data)
    if (event.type !== 'tool/result' || event.data.turn !== turn || event.data.message.isError) continue
    const id = event.data.message.toolCallId
    const name = calls.get(id)
    if (name !== 'write' && name !== 'edit') continue
    const proof = proofs.get(id)
    const meta = event.data.meta
    if (!record(meta) || !Array.isArray(meta.changes)) continue
    for (const change of meta.changes) {
      if (!record(change) || typeof change.path !== 'string' || !isAbsolute(change.path)) continue
      const path = mapWorkspacePath(root, realRoot, absolute(change.path))
      if (!inside(root, path)) continue
      const verified = proof?.path === path && proof.after !== undefined && proof.before !== undefined &&
        (proof.before !== null || (name === 'write' && change.kind === 'create'))
      mergeChange(changes, verified ? { path, before: proof.before, after: proof.after } : { path })
    }
  }
  return [...changes.values()]
}

function validHash(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
}

function parseManifest(raw: unknown, sessionId: string, checkpointId: string): FileCheckpoint {
  if (!record(raw) || raw.version !== FORMAT_VERSION || raw.sessionId !== sessionId || raw.checkpointId !== checkpointId) throw conflict(`检查点格式不受支持：${checkpointId}`)
  if (typeof raw.workspaceRoot !== 'string' || typeof raw.turn !== 'number' || typeof raw.endSeq !== 'number' || typeof raw.createdAt !== 'number' || typeof raw.partial !== 'boolean' || !Array.isArray(raw.files) || !Array.isArray(raw.trackedPaths) || !Array.isArray(raw.skipped)) throw conflict(`检查点格式不完整：${checkpointId}`)
  const files = raw.files.map((value) => {
    if (!record(value) || typeof value.path !== 'string' || typeof value.blob !== 'string' || typeof value.bytes !== 'number') throw conflict(`检查点文件记录非法：${checkpointId}`)
    return { path: absolute(value.path), blob: value.blob, bytes: value.bytes }
  })
  const trackedPaths = raw.trackedPaths.map((value) => {
    if (typeof value !== 'string') throw conflict(`检查点路径记录非法：${checkpointId}`)
    return absolute(value)
  })
  const skipped = raw.skipped.map((value) => {
    if (!record(value) || typeof value.path !== 'string' || !['missing', 'binary', 'too-large', 'symlink', 'unreadable'].includes(String(value.reason))) throw conflict(`检查点跳过记录非法：${checkpointId}`)
    return { path: absolute(value.path), reason: value.reason as FileCheckpointSkipped['reason'] }
  })
  const changes = Array.isArray(raw.changes) ? raw.changes.map((item): CheckpointChange => {
    if (!record(item) || typeof item.path !== 'string' || !isAbsolute(item.path)) throw conflict('检查点变更路径非法')
    const path = absolute(item.path)
    if (!validHash(item.after) || (item.before !== null && !validHash(item.before))) return { path }
    if (!files.some(file => file.path === path && file.blob === item.after)) return { path }
    return { path, before: item.before, after: item.after }
  }) : undefined
  return { checkpointId, sessionId, workspaceRoot: absolute(raw.workspaceRoot), turn: raw.turn, endSeq: raw.endSeq, createdAt: raw.createdAt, files, trackedPaths, partial: raw.partial, skipped, ...(changes ? { changes } : {}) }
}

/** Reject a final target *and every existing parent* that is a symlink. */
async function assertSafeDestination(workspaceRoot: string, path: string): Promise<void> {
  let current = path
  while (true) {
    await assertNotSymlink(current)
    if (current === workspaceRoot) return
    if (!inside(workspaceRoot, current)) break
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  throw conflict(`检查点目标不在工作区内：${path}`)
}

async function assertNotSymlink(path: string): Promise<void> {
  try {
    const info = await lstat(path)
    if (info.isSymbolicLink()) throw conflict(`拒绝经符号链接恢复：${path}`)
  } catch (cause) {
    if (isMissing(cause)) return
    throw cause
  }
}

function isUtf8Text(bytes: Buffer): boolean {
  if (bytes.includes(0)) return false
  return Buffer.from(bytes.toString('utf8'), 'utf8').equals(bytes)
}

async function atomicWrite(target: string, bytes: Buffer): Promise<void> {
  const temporary = `${target}.${process.pid}.${Date.now()}.tmp`
  try {
    await writeFile(temporary, bytes, { flag: 'wx' })
    await rename(temporary, target)
  } catch (cause) {
    await rm(temporary, { force: true })
    throw checkpointIo(`无法写入检查点：${target}`, cause)
  }
}

function manifestsRoot(home: string, sessionId: string): string { return join(home, 'checkpoints', sessionId, 'manifests') }
function blobsRoot(home: string, sessionId: string): string { return join(home, 'checkpoints', sessionId, 'blobs') }
function manifestPath(home: string, sessionId: string, checkpointId: string): string { return join(manifestsRoot(home, sessionId), `${checkpointId}.json`) }
function absolute(path: string): string { return normalizePath(resolve(path)) }
function realWorkspaceRoot(root: string): string {
  try {
    return normalizePath(realpathSync.native(root))
  } catch {
    return root
  }
}
function inside(root: string, path: string): boolean { const value = relative(root, path); return value !== '' && value !== '..' && !value.startsWith('../') && !value.startsWith('..\\') && !isAbsolute(value) }
function digest(bytes: Uint8Array): string { return createHash('sha256').update(bytes).digest('hex') }
function record(value: unknown): value is Record<string, unknown> { return typeof value === 'object' && value !== null && !Array.isArray(value) }
function byPath(left: { readonly path: string }, right: { readonly path: string }): number { return left.path.localeCompare(right.path) }
function isMissing(cause: unknown): boolean { return typeof cause === 'object' && cause !== null && 'code' in cause && (cause as { code?: unknown }).code === 'ENOENT' }
function assertSessionId(value: string): void { if (!/^[A-Za-z0-9._-]+$/.test(value)) throw invalid('sessionId 非法') }
function assertCheckpointId(value: string): void { if (!/^turn-\d+-seq-\d+$/.test(value)) throw invalid('checkpointId 非法') }
function invalid(message: string): LcodeErrorImpl { return new LcodeErrorImpl({ code: ERROR_CODES.EC_INVALID_PARAMS, message, userMessage: '检查点请求参数无效。', retryable: false }) }
function notFound(message: string): LcodeErrorImpl { return new LcodeErrorImpl({ code: ERROR_CODES.EC_NOT_FOUND, message, userMessage: '找不到这个文件检查点。', retryable: false }) }
function conflict(message: string): LcodeErrorImpl { return new LcodeErrorImpl({ code: ERROR_CODES.EC_CONFLICT, message, userMessage: '这个检查点不能安全恢复。', retryable: false }) }
function checkpointIo(message: string, cause: unknown): LcodeErrorImpl { return new LcodeErrorImpl({ code: ERROR_CODES.EF_PERMISSION_DENIED, message, userMessage: '读写文件检查点失败，工作区没有被恢复。', retryable: false, cause }) }
