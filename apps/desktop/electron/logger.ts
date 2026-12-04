import { appendFileSync, existsSync, mkdirSync, readdirSync, renameSync, statSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'

/**
 * 主进程诊断日志。
 *
 * ## 为什么需要
 *
 * 打包版的 `console.*` 输出**没有任何人去接**——双击启动没有终端，用户报"卡住了"
 * 时我们手上什么现场都没有。事件日志（`~/.lcode/sessions/*.jsonl`）只记录**协议层
 * 事实**（哪一轮、哪个工具、返回什么），进程内的异常、沙箱降级、插件加载失败这些
 * 只走 `console`，打包后直接消失。
 *
 * DSH 的对应能力在 Trajectory 视图（读事件日志），但**它也不解决进程级异常**。
 * 这一层是 Lcode 需要自己补的：把 `console` 落到文件，出问题时能拿到栈与上下文。
 *
 * ## 设计取舍
 *
 * | 维度 | 做法 | 理由 |
 * |---|---|---|
 * | 位置 | `<home>/logs/main-YYYY-MM-DD.log` | 与会话数据同目录，用户能一起打包发给我们 |
 * | 轮转 | 按天 + 单文件超限截断 | 不需要复杂轮转库；日志是诊断用，不是审计 |
 * | 保留 | 最近 7 天 | 够复现"昨天出的问题"，不会无限吃盘 |
 * | 格式 | 单行 `ISO时间 [级别] 消息 {结构化字段}` | 单行便于 grep；结构化字段便于机器解析 |
 * | 同步写入 | `appendFileSync` | 崩溃前的最后一条日志必须落盘——异步写会在崩溃时丢掉最关键的信息 |
 *
 * **同步写入是刻意的**：这层日志只在异常与关键节点打点（不是每步都写），
 * 同步开销可以忽略，换来的是"崩溃现场一定在"。
 */

/** 单文件上限：超过后轮转为 `.1` 并重新开始。 */
const MAX_BYTES = 4 * 1024 * 1024
/** 保留天数。 */
const KEEP_DAYS = 7

export type LogLevel = 'debug' | 'info' | 'warn' | 'error'

let logDir: string | null = null
let logFile: string | null = null
let initialized = false

/**
 * 初始化日志器。
 *
 * 失败**不抛**：日志是诊断辅助，初始化不了也不该让应用起不来。
 */
/**
 * 解析 Lcode Home（与 `@lcode/util` 的 `resolveLcodeHome` 同一规则）。
 *
 * 不 import 那个包是为了让主进程的日志初始化**不新增运行时依赖**——
 * 日志器要能在"其他东西都装配失败"时仍然工作，依赖越少越好。
 */
function resolveHomeFromEnv(): string | null {
  const override = process.env['LCODE_HOME']
  if (typeof override === 'string' && override.trim() !== '') return override.trim()
  const home = process.env['HOME'] ?? process.env['USERPROFILE']
  if (typeof home === 'string' && home.trim() !== '') return join(home.trim(), '.lcode')
  return null
}

export function initLogger(home?: string): void {
  try {
    const resolved = home ?? resolveHomeFromEnv()
    if (resolved === null) {
      initialized = false
      return
    }
    logDir = join(resolved, 'logs')
    mkdirSync(logDir, { recursive: true })
    initialized = true
    pruneOldLogs()
    rotateIfNeeded()
    write('info', 'logger', '诊断日志已启动', { dir: logDir })
  } catch {
    // 落盘不可用（只读盘、权限不足）：退回纯 console
    initialized = false
  }
}

function today(): string {
  const now = new Date()
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
}

function currentFile(): string | null {
  if (logDir === null) return null
  return join(logDir, `main-${today()}.log`)
}

/** 单文件超限时轮转成 `.1`（只保留一份历史，够用且简单）。 */
function rotateIfNeeded(): void {
  const file = currentFile()
  if (file === null) return
  try {
    if (!existsSync(file)) return
    if (statSync(file).size < MAX_BYTES) return
    const archived = `${file}.1`
    if (existsSync(archived)) unlinkSync(archived)
    renameSync(file, archived)
  } catch {
    // 轮转失败不影响继续写（只是文件变大）
  }
}

/** 清理超过保留天数的日志。 */
function pruneOldLogs(): void {
  if (logDir === null) return
  try {
    const cutoff = Date.now() - KEEP_DAYS * 24 * 60 * 60 * 1000
    for (const name of readdirSync(logDir)) {
      if (!name.startsWith('main-') || !name.endsWith('.log') && !name.endsWith('.log.1')) continue
      const full = join(logDir, name)
      try {
        if (statSync(full).mtimeMs < cutoff) unlinkSync(full)
      } catch {
        // 单个文件清理失败不中断
      }
    }
  } catch {
    // 读不到目录就算了
  }
}

/** 把结构化字段序列化成单行（超长截断，避免一条日志几 MB）。 */
function formatDetail(detail: unknown): string {
  if (detail === undefined) return ''
  try {
    const text = typeof detail === 'string' ? detail : JSON.stringify(detail)
    return text.length > 4_000 ? `${text.slice(0, 4_000)}…(truncated)` : text
  } catch {
    return String(detail)
  }
}

function serializeError(error: unknown): unknown {
  if (error instanceof Error) {
    return { name: error.name, message: error.message, stack: error.stack }
  }
  return error
}

/**
 * 写一条日志。
 *
 * 同时输出到 `console`：开发态仍能在终端看到，行为与之前一致。
 */
export function write(level: LogLevel, scope: string, message: string, detail?: unknown): void {
  const line = `${new Date().toISOString()} [${level}] [${scope}] ${message}${detail === undefined ? '' : ' ' + formatDetail(detail)}`
  // 开发/调试仍走 console，保持原有观感
  if (level === 'error') console.error(line)
  else if (level === 'warn') console.warn(line)
  else console.log(line)

  if (!initialized || logFile === null) {
    logFile = currentFile()
    if (logFile === null) return
  }
  try {
    /*
     * **同步写**：崩溃前的最后一条必须落盘。这层只在异常与关键节点打点，
     * 同步开销可忽略（不是每一步都写）。
     */
    appendFileSync(logFile, line + '\n', 'utf8')
  } catch {
    // 写失败不再递归报错（会刷屏）
  }
}

export const log = {
  debug: (scope: string, message: string, detail?: unknown): void => write('debug', scope, message, detail),
  info: (scope: string, message: string, detail?: unknown): void => write('info', scope, message, detail),
  warn: (scope: string, message: string, detail?: unknown): void => write('warn', scope, message, detail),
  /** 错误统一走这里：传 `Error` 会自动提取 name/message/stack。 */
  error: (scope: string, message: string, error?: unknown): void =>
    write('error', scope, message, error instanceof Error ? serializeError(error) : error),
}
