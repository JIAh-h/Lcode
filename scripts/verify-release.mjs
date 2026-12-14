import { createHash } from 'node:crypto'
import { appendFileSync, createReadStream, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { load } from 'js-yaml'

// 从当前检出的源码读取版本，避免误上传 out 中其他版本的安装器。
const version = JSON.parse(readFileSync('apps/desktop/package.json', 'utf8')).version
const tag = process.argv[2] ?? process.env.GITHUB_REF_NAME
if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version) || tag !== `v${version}`) {
  throw new Error(`发布标签 ${tag} 与桌面版本 ${version} 不匹配`)
}

const installer = `Lcode-Setup-${version}.exe`
for (const name of [installer, `${installer}.blockmap`, 'latest.yml', 'lcode-win32-x64.zip']) {
  const file = statSync(join('out', name))
  if (!file.isFile() || file.size === 0) throw new Error(`无效发布产物 ${name}`)
  console.log(`${name}  ${file.size} bytes`)
}

const manifest = load(readFileSync(join('out', 'latest.yml'), 'utf8'))
const entry = manifest?.files?.find(file => file.url === installer)
const path = join('out', installer)
if (manifest?.version !== version || manifest.path !== installer || entry?.size !== statSync(path).size) {
  throw new Error('latest.yml 的版本、文件名或大小与安装器不一致')
}
const hash = createHash('sha512')
for await (const chunk of createReadStream(path)) hash.update(chunk)
const sha512 = hash.digest('base64')
if (manifest.sha512 !== sha512 || entry.sha512 !== sha512) {
  throw new Error('latest.yml 的 SHA-512 与安装器不一致')
}
if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `installer=${installer}\n`)
console.log(`${tag} 发布产物校验通过`)
