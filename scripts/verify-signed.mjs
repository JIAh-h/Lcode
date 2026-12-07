/**
 * **校验打包产物是否真的签了名**。
 *
 * ## 为什么需要这个脚本
 *
 * `CSC_LINK` / `CSC_KEY_PASSWORD` 缺失时，electron-builder **不会失败**——它只是
 * 跳过签名并打一行日志。构建退出码 0，产物看起来正常，实际是个未签名的 exe。
 *
 * 「构建成功就以为签了」是发布流程里最危险的一种假设：等用户报"SmartScreen 拦截"
 * 才知道没签。所以发布脚本里必须有一步**显式校验**。
 *
 * ## 用法
 *
 * ```sh
 * node scripts/verify-signed.mjs                       # 校验 out/ 下所有 exe
 * node scripts/verify-signed.mjs "out/Lcode Setup.exe" # 校验指定文件
 * ```
 *
 * 退出码：
 * - `0` 全部已签名
 * - `1` 至少一个未签名
 * - `2` 没有可校验的产物
 */

import { existsSync, readdirSync, statSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join, resolve } from 'node:path'

const outDir = resolve(process.cwd(), 'out')

/** 递归收集 out/ 下的 exe（排除卸载器临时产物与 staging 里的 Electron runtime）。 */
function collectExes(dir, acc = []) {
  if (!existsSync(dir)) return acc
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) {
      /* staging 里的 Electron 自带 exe 太多（几百 MB 的运行时），不必逐个查 */
      if (entry.name === 'win-unpacked' || entry.name === 'lcode-win32-x64') continue
      collectExes(path, acc)
    } else if (entry.name.toLowerCase().endsWith('.exe') && !entry.name.includes('__uninstaller')) {
      acc.push(path)
    }
  }
  return acc
}

/**
 * 用 PowerShell 的 Authenticode 校验签名。
 *
 * 优先 `pwsh`（PowerShell 7），回落到 `powershell`（Windows 自带 5.1）——
 * CI 与开发机的 PATH 里不保证有 pwsh。
 */
function isSigned(path) {
  const script =
    `$s = Get-AuthenticodeSignature -LiteralPath '${path.replace(/'/g, "''")}';` +
    `Write-Output ($s.Status.ToString() + '|' + $s.SignerCertificate.Subject)`
  for (const shell of ['pwsh', 'powershell']) {
    try {
      const out = execFileSync(shell, ['-NoProfile', '-Command', script], { encoding: 'utf8' }).trim()
      const [status, subject = ''] = out.split('|')
      return { signed: status === 'Valid', subject: subject.trim(), status: status ?? 'Unknown' }
    } catch (err) {
      /* ENOENT = 这个 shell 不存在，试下一个；其它错误直接报告 */
      if (err && err.code === 'ENOENT') continue
      return { signed: false, subject: '', status: err instanceof Error ? err.message : String(err) }
    }
  }
  return { signed: false, subject: '', status: '找不到 pwsh 或 powershell' }
}

const targets =
  process.argv.slice(2).length > 0
    ? process.argv.slice(2).map((p) => resolve(process.cwd(), p))
    : collectExes(outDir)

if (targets.length === 0) {
  console.error('out/ 下没有找到可校验的 exe（先跑 pnpm package:setup）')
  process.exit(2)
}

let unsigned = 0
for (const path of targets) {
  if (!existsSync(path)) {
    console.error(`  ❌ 不存在：${path}`)
    unsigned += 1
    continue
  }
  const { signed, subject, status } = isSigned(path)
  const sizeMb = Math.round((statSync(path).size / 1024 / 1024) * 10) / 10
  if (signed) {
    console.log(`  ✅ ${path}（${sizeMb} MB）`)
    console.log(`     签名者：${subject}`)
  } else {
    console.log(`  ❌ ${path}（${sizeMb} MB）— 状态：${status}`)
    unsigned += 1
  }
}

if (unsigned > 0) {
  console.error('')
  console.error(`有 ${unsigned} 个产物未签名。`)
  console.error('发布前必须设置 CSC_LINK 与 CSC_KEY_PASSWORD（见 docs/33）。')
  console.error('本地调试可以跳过，但**不要把未签名的产物发给别人**。')
  process.exit(1)
}

console.log('')
console.log(`全部 ${targets.length} 个产物已签名。`)
