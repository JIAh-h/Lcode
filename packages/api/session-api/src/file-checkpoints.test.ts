import { mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { InMemorySessionStore } from '@lcode/session'
import { asSessionId, normalizePath } from '@lcode/util'
import { createLocalFileCheckpointService } from './file-checkpoints.ts'

const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map(async (root) => await rm(root, { recursive: true, force: true })))
})

describe('LocalFileCheckpointService', () => {
  it('工具报告工作区的真实路径时，快照和恢复仍使用会话选定的目录名', async () => {
    const { root, workspace, session, checkpoints } = harness()
    // 用父目录别名稳定模拟 Windows 临时路径的两种拼写，不依赖系统启用 8.3 短名。
    const alias = join(root, 'alias')
    symlinkSync(workspace, alias, process.platform === 'win32' ? 'junction' : 'dir')
    const selected = join(alias, 'project')
    mkdirSync(selected)
    const file = join(selected, 'entry.txt')
    writeFileSync(file, 'before')
    const first = await captureTurn(session, checkpoints, selected, 1, [{ callId: 'c1', path: realpathSync.native(file) }])
    expect(first.files.map(entry => entry.path)).toEqual([normalizePath(file)])
    writeFileSync(file, 'after')
    await captureTurn(session, checkpoints, selected, 2, [{ callId: 'c2', path: realpathSync.native(file), before: 'before' }])
    await checkpoints.restore({ sessionId: 'session-1', workspaceRoot: selected, session, checkpointId: first.checkpointId })
    expect(await readFile(file, 'utf8')).toBe('before')
  })

  it('恢复旧检查点会恢复已跟踪文本并删除后续工具创建的文件，历史只追加 restore 事件', async () => {
    const { home, workspace, session, checkpoints } = harness()
    void home
    const existing = join(workspace, 'tracked.txt')
    const createdLater = join(workspace, 'later.txt')
    writeFileSync(existing, 'first', 'utf8')
    const first = await captureTurn(session, checkpoints, workspace, 1, [{ callId: 'c1', path: existing }])

    writeFileSync(existing, 'second', 'utf8')
    writeFileSync(createdLater, 'later', 'utf8')
    await captureTurn(session, checkpoints, workspace, 2, [
      { callId: 'c2', path: existing, before: 'first' },
      { callId: 'c3', path: createdLater, before: null },
    ])
    const historyBeforeRestore = session.events()

    await expect(checkpoints.restore({ sessionId: 'session-1', workspaceRoot: workspace, session, checkpointId: first.checkpointId })).resolves.toEqual({
      restoredPaths: [existing.replaceAll('\\', '/')],
      removedPaths: [createdLater.replaceAll('\\', '/')],
      unrestoredPaths: [],
    })
    await expect(readFile(existing, 'utf8')).resolves.toBe('first')
    await expect(readFile(createdLater, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
    expect(session.events().slice(0, historyBeforeRestore.length)).toEqual(historyBeforeRestore)
    expect(session.events().at(-1)).toMatchObject({ type: 'checkpoint/restored', data: { checkpointId: first.checkpointId } })
  })

  it('二进制或超过上限的文件生成 partial 检查点，恢复时明确拒绝', async () => {
    const { workspace, session } = harness()
    const checkpoints = createLocalFileCheckpointService({ home: roots.at(-1)!, maxFileBytes: 8 })
    const binary = join(workspace, 'binary.bin')
    writeFileSync(binary, Buffer.from([0, 1, 2]))
    const checkpoint = await captureTurn(session, checkpoints, workspace, 1, [{ callId: 'binary', path: binary }])

    expect(checkpoint).toMatchObject({ partial: true, files: [], skipped: [{ path: binary.replaceAll('\\', '/'), reason: 'binary' }] })
    await expect(checkpoints.restore({ sessionId: 'session-1', workspaceRoot: workspace, session, checkpointId: checkpoint.checkpointId })).rejects.toMatchObject({
      code: 'EC-CONFLICT',
    })
  })

  it('allowPartial 回退能回退的文本，绝不删除没有备份的二进制文件', async () => {
    const { workspace, session } = harness()
    const checkpoints = createLocalFileCheckpointService({ home: roots.at(-1)!, maxFileBytes: 8 })
    const text = join(workspace, 'note.txt')
    const binary = join(workspace, 'asset.bin')
    writeFileSync(text, 'before', 'utf8')
    const first = await captureTurn(session, checkpoints, workspace, 1, [{ callId: 't1', path: text }])

    writeFileSync(text, 'after', 'utf8')
    writeFileSync(binary, Buffer.from([0, 1, 2]))
    const second = await captureTurn(session, checkpoints, workspace, 2, [
      { callId: 't2', path: text, before: 'before' },
      { callId: 'b1', path: binary },
    ])
    expect(second).toMatchObject({ partial: true, skipped: [{ path: binary.replaceAll('\\', '/'), reason: 'binary' }] })

    const restored = await checkpoints.restore({
      sessionId: 'session-1',
      workspaceRoot: workspace,
      session,
      checkpointId: first.checkpointId,
      allowPartial: true,
    })
    // 文本恢复到第一轮之后；二进制没有备份 → 原样保留并如实上报，而不是当作“后来新建的文件”删掉
    expect(restored.restoredPaths).toEqual([text.replaceAll('\\', '/')])
    expect(restored.unrestoredPaths).toEqual([binary.replaceAll('\\', '/')])
    await expect(readFile(text, 'utf8')).resolves.toBe('before')
    await expect(readFile(binary)).resolves.toEqual(Buffer.from([0, 1, 2]))
  })

  it('第二轮首次修改原有文件时还原改前内容，并保留第一轮文件的手工改动', async () => {
    const { workspace, session, checkpoints } = harness()
    const a = join(workspace, 'a.txt')
    const b = join(workspace, 'b.txt')
    writeFileSync(a, 'agent-A')
    writeFileSync(b, 'original-B')
    const first = await captureTurn(session, checkpoints, workspace, 1, [{ path: a, callId: 'a', before: 'original-A' }])
    writeFileSync(b, 'agent-B')
    await captureTurn(session, checkpoints, workspace, 2, [{ path: b, callId: 'b', before: 'original-B' }])
    writeFileSync(a, 'manual-A')
    const result = await checkpoints.restore({ session, sessionId: 'session-1', workspaceRoot: workspace, checkpointId: first.checkpointId })
    expect(result).toEqual({ restoredPaths: [normalizePath(b)], removedPaths: [], unrestoredPaths: [] })
    expect(readFileSync(a, 'utf8')).toBe('manual-A')
    expect(readFileSync(b, 'utf8')).toBe('original-B')
  })

  it('撤销首轮时手改文件与无证据文件都保留，严格模式拒绝整批，部分模式只撤销有依据的变更', async () => {
    const { workspace, session, checkpoints } = harness()
    const paths = ['created', 'edited', 'unknown', 'safe'].map(name => join(workspace, name))
    for (const path of paths) writeFileSync(path, 'agent')
    const first = await captureTurn(session, checkpoints, workspace, 1, [
      { path: paths[0]!, callId: 'a', before: null },
      { path: paths[1]!, callId: 'b', before: 'old' },
      { path: paths[2]!, callId: 'c' },
      { path: paths[3]!, callId: 'd', before: '' },
    ])
    writeFileSync(paths[0]!, 'manual')
    writeFileSync(paths[1]!, 'manual')
    const args = { session, sessionId: 'session-1', workspaceRoot: workspace, checkpointId: first.checkpointId, undoTurn: true }
    let marked = false
    await expect(checkpoints.restore({ ...args, beforeApply: async () => { marked = true } })).rejects.toMatchObject({ code: 'EC-CONFLICT' })
    expect(marked).toBe(false)
    expect(readFileSync(paths[3]!, 'utf8')).toBe('agent')
    const result = await checkpoints.restore({ ...args, allowPartial: true })
    expect(result.unrestoredPaths).toEqual(paths.slice(0, 3).map(p => normalizePath(p)).sort())
    expect(paths.map(p => readFileSync(p, 'utf8'))).toEqual(['manual', 'manual', 'agent', ''])
  })

  it('回退标记写入失败时不动文件，预检后用户手改也不会被覆盖', async () => {
    const { workspace, session, checkpoints } = harness()
    const path = join(workspace, 'late.txt')
    writeFileSync(path, 'agent')
    const first = await captureTurn(session, checkpoints, workspace, 1, [{ path, callId: 'a', before: 'original' }])
    const input = { session, sessionId: 'session-1', workspaceRoot: workspace, checkpointId: first.checkpointId, undoTurn: true }
    await expect(checkpoints.restore({ ...input, beforeApply: async () => { throw new Error('flush failed') } })).rejects.toThrow('flush failed')
    expect(readFileSync(path, 'utf8')).toBe('agent')
    const result = await checkpoints.restore({ ...input, beforeApply: async () => { writeFileSync(path, 'late manual') } })
    expect(result.unrestoredPaths).toEqual([normalizePath(path)])
    expect(readFileSync(path, 'utf8')).toBe('late manual')
  })

  it('旧版检查点缺少 changes 不推断文件为新建', async () => {
    const { home, workspace, session, checkpoints } = harness()
    const path = join(workspace, 'legacy.txt')
    writeFileSync(path, 'keep')
    const first = await captureTurn(session, checkpoints, workspace, 1, [{ path, callId: 'a' }])
    const manifest = join(home, 'checkpoints', 'session-1', 'manifests', first.checkpointId + '.json')
    const legacy = JSON.parse(readFileSync(manifest, 'utf8'))
    delete legacy.changes
    writeFileSync(manifest, JSON.stringify(legacy))
    const result = await checkpoints.restore({ session, sessionId: 'session-1', workspaceRoot: workspace, checkpointId: first.checkpointId, undoTurn: true, allowPartial: true })
    expect(result.unrestoredPaths).toEqual([normalizePath(path)])
    expect(readFileSync(path, 'utf8')).toBe('keep')
  })

  it('同一文件连续修改还原最初版本，中间有人手改时停止', async () => {
    const { workspace, session, checkpoints } = harness()
    const path = join(workspace, 'multi.txt')
    const first = await captureTurn(session, checkpoints, workspace, 1, [])
    writeFileSync(path, 'second')
    await captureTurn(session, checkpoints, workspace, 2, [{ path, callId: 'a', before: 'initial' }])
    writeFileSync(path, 'third')
    await captureTurn(session, checkpoints, workspace, 3, [{ path, callId: 'b', before: 'second' }])
    const args = { session, sessionId: 'session-1', workspaceRoot: workspace, checkpointId: first.checkpointId }
    await checkpoints.restore(args)
    expect(readFileSync(path, 'utf8')).toBe('initial')
    writeFileSync(path, 'fourth')
    await captureTurn(session, checkpoints, workspace, 4, [{ path, callId: 'c', before: 'manual' }])
    await expect(checkpoints.restore(args)).rejects.toMatchObject({ code: 'EC-CONFLICT' })
    expect(readFileSync(path, 'utf8')).toBe('fourth')
  })

  it('只使用成功 write/edit 的受影响路径，不会因为伪造元数据快照工作区外文件', async () => {
    const { workspace, root, session, checkpoints } = harness()
    const inside = join(workspace, 'inside.txt')
    const outside = join(root, 'outside.txt')
    writeFileSync(inside, 'inside', 'utf8')
    writeFileSync(outside, 'outside', 'utf8')
    session.append({ type: 'turn/start', data: { turn: 1 } })
    appendToolResult(session, 1, 'write-ok', 'write', inside)
    session.append({ type: 'tool/call', data: { turn: 1, step: 1, callId: 'not-write', name: 'shell', arguments: '{}' } })
    session.append({ type: 'tool/result', data: { turn: 1, step: 1, message: { role: 'user', toolCallId: 'not-write', content: '', isError: false }, meta: { changes: [{ path: outside }] } } as never })
    const end = session.append({ type: 'turn/end', data: { turn: 1, reason: 'completed' } })
    const checkpoint = await checkpoints.capture({ sessionId: 'session-1', workspaceRoot: workspace, session, turn: 1, endSeq: end.seq })

    expect(checkpoint.files.map((file) => file.path)).toEqual([inside.replaceAll('\\', '/')])
  })
})

function harness(): { readonly root: string; readonly home: string; readonly workspace: string; readonly session: InMemorySessionStore; readonly checkpoints: ReturnType<typeof createLocalFileCheckpointService> } {
  const root = mkdtempSync(join(tmpdir(), 'lcode-checkpoints-'))
  roots.push(root)
  const home = join(root, 'home')
  const workspace = join(root, 'workspace')
  mkdirSync(workspace, { recursive: true })
  const session = new InMemorySessionStore(asSessionId('session-1'))
  return { root, home, workspace, session, checkpoints: createLocalFileCheckpointService({ home }) }
}

async function captureTurn(
  session: InMemorySessionStore,
  checkpoints: ReturnType<typeof createLocalFileCheckpointService>,
  workspace: string,
  turn: number,
  changes: readonly { readonly callId: string; readonly path: string; readonly before?: string | null }[],
) {
  session.append({ type: 'turn/start', data: { turn } })
  for (const { callId, path, before } of changes) {
    session.append({ type: 'tool/call', data: { turn, step: 1, callId, name: 'write', arguments: '{}' } })
    if (before !== undefined) await checkpoints.recordChange({
      sessionId: 'session-1', workspaceRoot: workspace, session, callId, path, before,
      afterHash: createHash('sha256').update(readFileSync(path)).digest('hex'),
    })
    session.append({
      type: 'tool/result',
      data: { turn, step: 1, message: { role: 'user', toolCallId: callId, content: '', isError: false }, meta: { changes: [{ path, kind: before === null ? 'create' : 'modify' }] } },
    })
  }
  const end = session.append({ type: 'turn/end', data: { turn, reason: 'completed' } })
  return await checkpoints.capture({ sessionId: 'session-1', workspaceRoot: workspace, session, turn, endSeq: end.seq })
}

function appendToolResult(session: InMemorySessionStore, turn: number, callId: string, name: 'write' | 'edit', path: string) {
  session.append({ type: 'tool/call', data: { turn, step: 1, callId, name, arguments: '{}' } })
  return session.append({
    type: 'tool/result',
    data: { turn, step: 1, message: { role: 'user', toolCallId: callId, content: '', isError: false }, meta: { changes: [{ path }] } },
  })
}
