const { cpSync, mkdtempSync, rmSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { dirname, join } = require('node:path')

// 仅开发和自检使用。工作区可能继承特殊 ACL，Windows 下直接从该目录运行
// electron.exe 会让沙箱子进程在加载 preload 之前崩溃。只复制运行时，应用代码仍来自项目。
module.exports = function prepareElectron() {
  const executable = require('electron')
  if (process.platform !== 'win32') return executable
  const folder = mkdtempSync(join(tmpdir(), 'lcode-electron-'))
  process.once('exit', () => {
    try {
      rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 })
    } catch (error) {
      console.warn('Electron 临时目录清理失败', folder, error.message)
    }
  })
  cpSync(dirname(executable), folder, { recursive: true })
  return join(folder, 'electron.exe')
}
