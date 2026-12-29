import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parsePluginManifest, type PluginManifest } from '@lcode/plugin-manifest'

export const MAX_PACKAGE_BYTES = 4 * 1024 * 1024
export type PortableMember = { manifest: PluginManifest; source: string }
export type Publisher = { publisher: string; description: string; name: string }
export type PackageSummary = Publisher & { fingerprint: string; digest: string; group: string }
export const digest = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')
export const refKey = (p: { id: string; version: string }) => p.id + '@' + p.version
const format = 'lcode.studio/1'
const device = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i
function label(value: unknown, max: number, optional = false) {
  if (
    typeof value !== 'string' ||
    (!optional && !value.trim()) ||
    value.length > max ||
    /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(value)
  )
    throw Error('无效的分享信息')
  return value.trim()
}

// No archive paths, directory tree, package scripts, external files or runtime data.
function member(input: PortableMember): PortableMember {
  const manifest = parsePluginManifest(input.manifest)
  const { id, entry, version } = manifest
  if (
    !manifest.contributes.studio ||
    id.length > 100 ||
    device.test(id) ||
    !/^\d{1,9}\.\d{1,9}\.\d{1,9}$/.test(version) ||
    !/^\.\/[\w-]{1,80}\.js$/.test(entry) ||
    device.test(entry.slice(2)) ||
    Buffer.byteLength(JSON.stringify(manifest)) > 65536 ||
    typeof input.source !== 'string' ||
    Buffer.byteLength(input.source) > 131072
  )
    throw Error('仅支持 SDK 2 单入口脚本、正式版本号和受限大小的清单')
  label(manifest.name, 128)
  return { manifest, source: input.source }
}
function payload(meta: Publisher, entries: PortableMember[]) {
  if (!Array.isArray(entries) || entries.length < 1 || entries.length > 16) throw Error('请选择 1–16 个插件')
  const members = entries.map(member).sort((a, b) => a.manifest.id.localeCompare(b.manifest.id, 'en'))
  if (new Set(members.map((m) => m.manifest.id)).size !== members.length)
    throw Error('一个组合内不能有同一插件的多个版本')
  return {
    format,
    name: label(meta.name, 80),
    publisher: label(meta.publisher, 80),
    description: label(meta.description, 400, true),
    members,
  }
}

async function signingKey(home: string) {
  const folder = join(home, 'plugin-identity')
  const file = join(folder, 'publisher.pem')
  await mkdir(folder, { recursive: true, mode: 0o700 })
  try {
    await writeFile(file, generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }), {
      flag: 'wx',
      mode: 0o600,
    })
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
  }
  return createPrivateKey(await readFile(file))
}
export async function encodeArchive(home: string, meta: Publisher, members: PortableMember[]) {
  const data = payload(meta, members)
  const key = await signingKey(home)
  const publicKey = createPublicKey(key).export({ type: 'spki', format: 'der' }).toString('base64')
  const signature = sign(null, Buffer.from(JSON.stringify(data)), key).toString('base64')
  const bytes = Buffer.from(JSON.stringify({ publicKey, signature, data }))
  decodeArchive(bytes)
  return bytes
}

// A candidate is untrusted, whether it came from a local file or a future catalog.
export function decodeArchive(bytes: Buffer): PackageSummary & { members: PortableMember[] } {
  if (!bytes.length || bytes.length > MAX_PACKAGE_BYTES) throw Error('插件包为空或超过 4 MiB')
  const { publicKey, signature, data } = JSON.parse(bytes.toString('utf8'))
  if (
    typeof publicKey !== 'string' ||
    publicKey.length > 100 ||
    typeof signature !== 'string' ||
    signature.length > 100 ||
    data?.format !== format
  )
    throw Error('不支持的插件包格式')
  const key = createPublicKey({ key: Buffer.from(publicKey, 'base64'), type: 'spki', format: 'der' })
  const canonical = key.export({ type: 'spki', format: 'der' })
  const sig = Buffer.from(signature, 'base64')
  if (
    key.asymmetricKeyType !== 'ed25519' ||
    publicKey !== canonical.toString('base64') ||
    signature !== sig.toString('base64') ||
    !verify(null, Buffer.from(JSON.stringify(data)), key, sig) ||
    !bytes.equals(Buffer.from(JSON.stringify({ publicKey, signature, data })))
  )
    throw Error('签名校验失败，插件包可能已损坏或被修改')
  const { name, description, publisher, members } = payload(data, data.members)
  const group =
    members.length === 1
      ? 'plugin:' + members[0]!.manifest.id
      : 'bundle:' + digest(members.map((m) => m.manifest.id).join('\n'))
  return { name, description, publisher, group, members, fingerprint: digest(canonical), digest: digest(bytes) }
}
