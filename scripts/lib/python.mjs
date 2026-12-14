import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

/**
 * 跨平台 Python 解释器解析。
 *
 * Windows 上 Python 的启动器是 `py`（`python` 往往不存在），POSIX 上是 `python3`。
 * 之前 `check:docs` 直接写死 `python`，在 Windows 上以退出码 9009（命令未找到）失败——
 * 那既不是文档有问题，也不是脚本有问题，只是解释器名字不同。
 *
 * 解析顺序：`LCODE_PYTHON`（显式覆盖）→ `python3` → `python` → `py -3`。
 */

/** 候选解释器；`args` 是「确认它真的是 Python 3 且能跑脚本」所需的前导参数 */
const CANDIDATES = [
  { command: 'python3', args: [] },
  { command: 'python', args: [] },
  { command: 'py', args: ['-3'] },
  ...windowsCandidates(),
]

function works(command, args, extraArgs) {
  const probe = spawnSync(command, [...args, ...extraArgs], { encoding: 'utf8' })
  return probe.status === 0
}

/**
 * 解析出一个可用的 Python 3 解释器。
 * 返回 `{ command, args }`，调用方把它与脚本路径拼起来；找不到时返回 null（**不抛**，
 * 由调用方决定是降级跳过还是报错）。
 */
export function resolvePython() {
  const override = process.env['LCODE_PYTHON']
  if (typeof override === 'string' && override.trim() !== '') {
    const command = override.trim()
    return works(command, [], ['--version']) ? { command, args: [] } : null
  }
  for (const candidate of CANDIDATES) {
    if (works(candidate.command, candidate.args, ['--version'])) {
      return { command: candidate.command, args: candidate.args }
    }
  }
  return null
}

function windowsCandidates() {
  if (process.platform !== 'win32') return []
  const roots = [process.env['LOCALAPPDATA'], process.env['ProgramFiles']].filter((root) => typeof root === 'string' && root !== '')
  const versions = ['Python313', 'Python312', 'Python311', 'Python310']
  return roots.flatMap((root) =>
    versions
      .map((version) => ({ command: join(root, 'Programs', 'Python', version, 'python.exe'), args: [] }))
      .filter((candidate) => existsSync(candidate.command)),
  )
}
