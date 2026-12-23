import { realpathSync, statSync } from 'node:fs'
import { isAbsolute, relative, resolve } from 'node:path'
import { checks, validate, type Draft, type Scope } from '@lcode/automation'
import { createLocalPermissionPresets, createLocalWorkspaceTrust } from '@lcode/permission-presets'
import type { ShellService } from '@lcode/shell'
import type { StudioHost } from '@lcode/plugin-host'
import { shellArgvFor } from '@lcode/tool-shell'
import { checkReport } from '@lcode/orchestration-local'
import { normalizePath } from '@lcode/util'
import { readGit } from './git.ts'

export interface Dependencies {
  home: string
  shell: ShellService
  studio: StudioHost
  enabledPlugins: () => string[]
  readOnly: () => boolean
}
export interface Execution {
  signal: AbortSignal
  guard: () => void
  record: (line: string) => void
  charge: (line: string) => void
  started: () => void
}

export class Actions {
  constructor(readonly deps: Dependencies) {}
  workspaces() {
    return createLocalWorkspaceTrust({ home: this.deps.home }).list().map(w => ({ ...w, path: normalizePath(w.path) }))
  }
  scope(d: Draft): Scope {
    validate(d)
    const { home, studio } = this.deps
    const a = d.action
    const grant = this.workspaces().find(w => w.path === normalizePath(resolve(d.workspace)))
    if (!grant || !isAbsolute(d.workspace)) throw Error('工作区未获信任')
    const root = realpathSync(grant.path)
    const rel = relative(root, realpathSync(home))
    if (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..\\') && !rel.startsWith('../'))
      throw Error('自动化项目不能包含 Lcode 的数据目录')
    if (this.deps.readOnly() || createLocalPermissionPresets({ home }).get() === '只读')
      throw Error('只读模式已阻止自动化')
    const stat = statSync(root)
    if (!stat.isDirectory()) throw Error('工作区不可用')
    const identity = [normalizePath(root), stat.dev, stat.ino].join(':')
    const base = { trustedAt: grant.trustedAt, identity }
    if (a.kind === 'plugin') {
      const { effects, plugins, fingerprint } = studio.automationPlan(a, a.name)
      const enabled = this.deps.enabledPlugins()
      if (plugins.some(id => !enabled.includes(id))) throw Error('依赖的插件已停用或更换版本')
      if (effects.some(x => x !== 'git' && !checks.some(c => c === x))) throw Error('插件包含不支持的项目命令')
      return { ...base, effects, plugins, fingerprint }
    }
    return { ...base, plugins: [], fingerprint: '', effects: a.kind === 'summary' ? ['git', 'git log'] : [a.command] }
  }

  async execute(d: Draft, scope: Scope, ctx: Execution) {
    const { shell, studio } = this.deps
    const { action: a, workspace: cwd } = d
    let failed = ''
    const performed = new Set<string>()
    const authorize = (command: string) => {
      if (!scope.effects.includes(command) || performed.has(command)) throw Error('命令未授权或重复')
      performed.add(command)
      ctx.guard()
    }
    const git = async (command: 'git' | 'git log', signal: AbortSignal) => {
      authorize(command)
      const info = await readGit(cwd, command === 'git log', signal)
      ctx.record(command + ' · ' + info.count)
      return info
    }
    const issue = async (command: string, signal: AbortSignal) => {
      authorize(command)
      // AppContainer 不能枚举盘根，也未必能创建第二个 Node 进程。仅调节测试框架的进程模型。
      const argv = process.platform === 'win32' && command === 'node --test'
        ? ['node.exe', '--preserve-symlinks', '--preserve-symlinks-main', '--test', '--experimental-test-isolation=none']
        : shellArgvFor(command)
      const result = await shell.run(argv, {
        cwd, signal, timeoutMs: d.budget.timeoutSeconds * 1000,
        sandboxPolicy: { mode: 'workspace-write', workspaceRoot: cwd, allowNetwork: false },
        unattended: { beforeSpawn: () => {
          ctx.guard()
          signal.throwIfAborted()
          ctx.record('执行 · ' + argv.join(' '))
          ctx.started()
        } },
      })
      if (result.kind !== 'foreground' || result.timedOut || result.aborted || result.signal || typeof result.exitCode !== 'number')
        throw Error('命令被中断，结果待核实')
      const { stdout, stderr, exitCode } = result
      ctx.record(command + ' · exit ' + exitCode)
      const { empty } = checkReport(command, exitCode, stdout, stderr)
      const missing = !stdout.trim() && !stderr.trim()
      if (exitCode !== 0 || empty || missing) failed = empty || (missing && !exitCode) ? '未执行有效测试' : '项目检查失败'
      return { status: exitCode ? 'failed' : empty || missing ? 'empty' : 'passed', exitCode, empty: empty || missing,
        stdout: stdout.slice(-12000), stderr: stderr.slice(-12000) }
    }

    let output: string
    if (a.kind === 'summary') {
      ctx.charge('Git 变更')
      const changes = await git('git', ctx.signal)
      ctx.charge('今日提交')
      const commits = await git('git log', ctx.signal)
      output = '今日提交\n' + (commits.summary || '暂无') + '\n工作区变更 · ' + changes.count + '\n' + changes.summary
    } else if (a.kind === 'check') {
      ctx.charge(a.command)
      const result = await issue(a.command, ctx.signal)
      output = [a.command, result.stdout, result.stderr].filter(Boolean).join('\n')
    } else {
      ctx.charge(a.id + '/' + a.name)
      output = await studio.automate(a, a.name, a.input, scope.fingerprint, async (effect, abort, path) => {
        ctx.record(path.join(' → '))
        if (effect.op === 'git' && effect.value === 'status') return git('git', abort)
        if (effect.op === 'check' && checks.some(c => c === effect.value)) return issue(effect.value, abort)
        throw Error('插件请求超出自动化授权')
      }, ctx.signal, ctx.charge)
      if (scope.effects.some(x => checks.some(c => c === x)) && !checks.some(c => performed.has(c)))
        failed = '未取得项目检查证据'
    }
    return { failed, output: output.slice(-16384) }
  }
}
