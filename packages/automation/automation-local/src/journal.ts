import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { openDatabase } from '@lcode/session-persistence-sqlite'
import { normalizePath } from '@lcode/util'
import { validate, type Rule, type Run } from '@lcode/automation'

type Database = ReturnType<typeof openDatabase>
interface Entry {
  v: 1
  at: number
  op: string
  rule: Rule
  run?: Run
}

/**
 * JSONL 是唯一运行记录。SQLite 只维护规则、最近结果和预算的可重建索引。
 * 所有读写者先取得同一写锁。先同步日志，再提交投影，崩溃留下的差异在下一次访问前重放。
 */
export class Journal {
  private readonly db: Database
  private readonly file: string
  private readonly lock: Database
  private readonly rules = new Map<string, Rule>()
  private position = -1
  constructor(home: string) {
    const dir = normalizePath(join(home, 'automation'))
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    this.file = join(dir, 'events.jsonl')
    this.db = openDatabase(join(dir, 'projection.sqlite'), { timeout: 3000 })
    this.lock = openDatabase(join(dir, 'runner.sqlite'), { timeout: 0 })
    this.db.exec('CREATE TABLE IF NOT EXISTS runs(id TEXT PRIMARY KEY, rule TEXT, started INTEGER, result TEXT);' +
      'CREATE INDEX IF NOT EXISTS by_time ON runs(rule, started); CREATE INDEX IF NOT EXISTS recent ON runs(started);')
  }

  /** 独立连接持有 OS 文件锁。只有进程退出或完成当前执行并显式释放后才能换主。 */
  lead(): boolean {
    if (this.lock.inTransaction) return true
    try { this.lock.exec('BEGIN IMMEDIATE'); return true }
    catch (e) { if ((e as { code?: string }).code === 'SQLITE_BUSY') return false; throw e }
  }
  get owner() { return this.lock.inTransaction }
  close() { this.lock.close(); this.db.close() }

  access<T>(fn: (rules: Map<string, Rule>) => T): T {
    try {
      return this.db.transaction(() => {
        const size = existsSync(this.file) ? statSync(this.file).size : 0
        if (this.position > size) throw Error('自动化日志已缩短，请检查数据')
        if (size !== this.position) {
          if (this.position < 0) {
            this.db.exec('DELETE FROM runs')
            this.rules.clear()
            this.position = 0
          }
          if (size) {
            const fd = openSync(this.file, 'r')
            try {
              const buffer = Buffer.allocUnsafe(Math.min(256 * 1024, size - this.position))
              let tail = Buffer.alloc(0)
              let at = this.position
              while (at < size) {
                const n = readSync(fd, buffer, 0, Math.min(size - at, buffer.length), at)
                if (!n) throw Error('自动化日志读取中断')
                at += n
                const bytes = Buffer.concat([tail, buffer.subarray(0,n)])
                const cut = bytes.lastIndexOf(10)
                if (cut >= 0) {
                  for (const line of bytes.toString('utf8',0,cut).split('\n')) this.project(JSON.parse(line))
                }
                tail = bytes.subarray(cut+1)
              }
              if (tail.length) throw Error('自动化日志尾部不完整，已暂停调度')
            } finally { closeSync(fd) }
          }
          this.position = size
        }
        return fn(this.rules)
      }).immediate()
    } catch (e) {
      this.position = -1
      throw e
    }
  }

  private project(entry: Entry) {
    const { rule, run } = entry
    if (entry.v !== 1 || !rule?.id || (run && run.rule !== rule.id)) throw Error('无法识别的自动化日志')
    validate(rule)
    const last = run ?? this.rules.get(rule.id)?.last
    this.rules.set(rule.id, last ? { ...rule, last } : rule)
    if (run) this.db.prepare('INSERT OR REPLACE INTO runs VALUES(?,?,?,?)')
      .run(run.id, rule.id, run.started, JSON.stringify(run))
  }

  append(op: string, at: number, rule: Rule, run?: Run) {
    if (!this.db.inTransaction) throw Error('自动化操作缺少事务')
    const snapshot = { ...rule }
    delete snapshot.last
    const entry: Entry = { v: 1, op, at, rule: snapshot, ...(run && { run }) }
    const data = JSON.stringify(entry) + '\n'
    appendFileSync(this.file, data, { mode: 0o600, flush: true })
    this.position += Buffer.byteLength(data)
    this.project(entry)
  }

  recent(): Run[] {
    return (this.db.prepare('SELECT result FROM runs ORDER BY started DESC, rowid DESC LIMIT 80').all() as { result: string }[])
      .map(r => JSON.parse(r.result) as Run)
  }

  count(id: string, since: number) {
    return this.db.prepare('SELECT COUNT(*) FROM runs WHERE rule=? AND started>=?').pluck().get(id, since) as number
  }
}
