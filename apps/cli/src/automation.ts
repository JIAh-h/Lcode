import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createInterface } from 'node:readline/promises'
import { controls, type Control, type Draft } from '@lcode/automation'
import { propose } from '@lcode/tool-automation'
import { createAgentRuntime, createAutomation } from '@lcode/lcode-desktop'
import { resolveLcodeHome } from '@lcode/util'

const usage = 'lcode automation list | history [id] | plan <需求> | preview <file> | enable <file> | trial <file> | serve | ' +
  controls.join(' | ') + ' <id>'

export async function runAutomationCommand([op, ...args]: string[]) {
  if (!op || op === '--help') { console.log(usage); return 0 }
  const rt = await createAgentRuntime({
    home: resolveLcodeHome(), profile: 'cli-default',
    // serve 可从任意用户仓库启动。只从 CLI 的分发目录定位 helper。
    sandboxHelperPaths: ['../../../packages/sandbox/sandbox-win32/native/', '../native/']
      .map(dir => fileURLToPath(new URL(dir + 'lcode-sandbox-win32.exe', import.meta.url))),
  })
  const auto = createAutomation(rt)
  const print = (value: unknown) => console.log(JSON.stringify(value, null, 2))
  try {
    const arg = args[0]
    if (op === 'serve') {
      auto.start()
      if (!auto.snapshot().owner) throw Error('另一个 Lcode 进程正在调度，使用 list 查看')
      console.error('自动化调度已启动，Ctrl+C 停止。')
      await new Promise<void>(done => {
        const stop = () => { process.off('SIGINT', stop); process.off('SIGTERM', stop); done() }
        process.once('SIGINT', stop)
        process.once('SIGTERM', stop)
      })
    } else if (op === 'list') print(auto.snapshot().rules)
    else if (op === 'history') print(auto.snapshot().runs.filter(r => !arg || r.rule === arg))
    else if (op === 'plan') print(propose(args.join(' '), process.cwd(), rt.plugins.studio.actions()))
    else if (arg && (op === 'preview' || op === 'trial' || op === 'enable')) {
      const draft = JSON.parse(readFileSync(arg, 'utf8')) as Draft
      const scope = auto.preview(draft)
      print({ draft, scope, modelCalls: 0, network: false })
      if (op === 'preview') return 0
      if (!process.stdin.isTTY) throw Error('请在交互终端确认授权')
      const rl = createInterface({ input: process.stdin, output: process.stderr })
      try {
        const answer = await rl.question('项目脚本可修改工作区。确认' + (op === 'trial' ? '单次试运行' : '持续运行') + '请键入 ' + op + '：')
        if (answer !== op) return 1
      } finally { rl.close() }
      print({ id: auto.enable(draft, scope, op === 'trial') })
      await auto.tick()
    } else if (arg && controls.includes(op as Control)) {
      auto.control(arg, op as Control)
      if (op === 'run') await auto.tick()
      print(auto.snapshot().rules.find(r => r.id === arg))
    } else throw Error(usage)
    return 0
  } finally {
    try { await auto.close() } finally { await rt.dispose() }
  }
}
