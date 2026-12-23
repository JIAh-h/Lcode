const { cpSync, mkdtempSync, rmSync } = require('node:fs')
const { rm } = require('node:fs/promises')
const { tmpdir } = require('node:os')
const { dirname, join } = require('node:path')

// 仅开发和自检使用。工作区可能继承特殊 ACL，Windows 下直接从该目录运行
// electron.exe 会让沙箱子进程在加载 preload 之前崩溃。只复制运行时，应用代码仍来自项目。
module.exports = function prepareElectron() {
  const executable = require('electron')
  if (process.platform !== 'win32') return executable
  const folder = mkdtempSync(join(tmpdir(), 'lcode-electron-'))
  const options = { recursive: true, force: true, maxRetries: 10, retryDelay: 150 }
  const cleanup = () => {
    try {
      rmSync(folder, options)
    } catch (error) {
      console.warn('Electron 临时目录清理失败', folder, error.message)
    }
  }
  // 显式 process.exit 时只能同步兜底。自然退出时允许异步重试，等待 GPU 等子进程释放目录。
  process.once('exit', cleanup)
  process.once('beforeExit', async () => {
    try {
      await rm(folder, options)
      process.off('exit', cleanup)
    } catch {
      // 保留 exit 兜底和最终诊断。
    }
  })
  cpSync(dirname(executable), folder, { recursive: true })
  return join(folder, 'electron.exe')
}
