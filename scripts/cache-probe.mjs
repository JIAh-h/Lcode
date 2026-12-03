/**
 * 前缀缓存可行性实测。
 *
 * 目的：验证「摘要请求回放原会话前缀」能否命中提供方 cache。
 *
 * 三个场景对比：
 *   A. 完全相同的前缀连发两次     → 命中应该是满的（基线）
 *   B. 同 system + 同历史，只改末尾指令 → 这才是摘要场景要验证的
 *   C. 换 system（模拟现在的实现） → 命中应该为 0（对照组）
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const home = join(process.env.USERPROFILE, '.lcode')

function readKey(ref) {
  for (const f of ['b238fc8d670e4f32f8c2868a', 'cbaaf038a7e8bf0e22db8eb9', 'e4e4376f442e285b4d1b148e']) {
    try {
      const j = JSON.parse(readFileSync(join(home, 'credentials', `${f}.json`), 'utf8'))
      if (j.ref === ref) return j.value
    } catch { /* 跳过 */ }
  }
  throw new Error(`找不到凭据 ${ref}`)
}

const settings = JSON.parse(readFileSync(join(home, 'settings.json'), 'utf8'))
const provider = settings.model.providers.find((p) => p.name === 'custom-deepseek-v4-1-flash')
const key = readKey(provider.api_key_ref)
const endpoint = `${provider.base_url.replace(/\/$/, '')}/chat/completions`

/** 造一段足够长的前缀（DeepSeek 要求 ≥64 token 才可能命中） */
function makeHistory(turns) {
  const out = []
  for (let i = 1; i <= turns; i += 1) {
    out.push({
      role: 'user',
      content: `第 ${i} 轮：请检查 packages/core/agent-loop/src/engine.ts 里的 turn 生命周期，重点看 turnStartedAt 的注入时机是否正确。`,
    })
    out.push({
      role: 'assistant',
      content: `第 ${i} 轮回答：engine.ts 中 turnStartedAt 在 turn/start 时赋值，并注入到 tool scope；tool-fs 的 delete 工具用 mtimeMs < turnStartedAt 判断文件是否为本轮新建。结论是时序正确，但需注意 ${i} 处边界。`,
    })
  }
  return out
}

async function call(label, messages, system) {
  const body = {
    model: provider.model,
    messages: system === undefined ? messages : [{ role: 'system', content: system }, ...messages],
    max_tokens: 16,
    temperature: 0,
    stream: false,
  }
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    body: JSON.stringify(body),
  })
  const text = await res.text()
  if (!res.ok) {
    console.log(`${label}: HTTP ${res.status} ${text.slice(0, 200)}`)
    return undefined
  }
  const json = JSON.parse(text)
  const u = json.usage ?? {}
  const cached = u.prompt_tokens_details?.cached_tokens ?? 0
  console.log(`${label}: prompt=${u.prompt_tokens ?? '?'} cached=${cached} (${u.prompt_tokens ? Math.round((cached / u.prompt_tokens) * 100) : 0}%)`)
  return { prompt: u.prompt_tokens ?? 0, cached }
}

const sys = '你是一个代码审查助手。回答简短。'
const history = makeHistory(30)
const tail = { role: 'user', content: '请总结上面的历史。' }

console.log('[模型]', provider.model, '| [端点]', endpoint)
console.log('')

// A. 完全相同，连发两次（预热 + 复读）
await call('A1 基线首次', [...history, tail], sys)
const a2 = await call('A2 基线复读', [...history, tail], sys)

// B. 同 system + 同历史，只改末尾指令（摘要场景）
const b = await call('B  只改末尾指令', [...history, { role: 'user', content: '请把上面的历史压成检查点，保留文件路径与错误信息。' }], sys)

// C. 换 system（模拟现在的实现）
const c = await call('C  换掉 system', [...history, tail], '你是一个上下文压缩器。把给定的历史对话压缩成一段摘要。')

console.log('')
console.log('[A2 是否命中]', a2 && a2.cached > 0 ? 'YES' : 'NO')
console.log('[B 是否命中]', b && b.cached > 0 ? 'YES' : 'NO')
console.log('[C 是否命中]', c && c.cached > 0 ? 'YES' : 'NO')
