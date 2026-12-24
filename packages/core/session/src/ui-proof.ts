export type UiEntry = {
  step: number
  op: string
  target: string
  ok: boolean
  elapsed: number
  image?: { type: 'image-ref'; hash: string; bytes: number; mediaType: 'image/png' }
}

export type UiProof = {
  target: string
  root: string
  mobile: boolean
  status: 'passed' | 'failed' | 'unverified'
  entries: UiEntry[]
}

/** Only read structured host metadata, never text from the page, plugin or assistant. */
export function uiProofsOf(meta: unknown): UiProof[] {
  const proofs = (meta as { uiProofs?: UiProof[] } | null)?.uiProofs
  if (!Array.isArray(proofs) || proofs.length !== 1) return []
  const p = proofs[0]
  if (!p || typeof p.target !== 'string' || !p.target || typeof p.root !== 'string' || !p.root ||
      typeof p.mobile !== 'boolean' || !Array.isArray(p.entries) || !p.entries.length || p.entries.length > 12) return []
  let status: UiProof['status'] = 'unverified'
  for (const [i, e] of p.entries.entries()) {
    if (status === 'failed' || !e || e.step !== i + 1 || typeof e.ok !== 'boolean' ||
        typeof e.target !== 'string' || !Number.isFinite(e.elapsed) || e.elapsed < 0 ||
        !['observe','click','fill','press','scroll','wait','assert','screenshot'].includes(e.op)) return []
    if (['click','fill','press','wait','assert'].includes(e.op) !== Boolean(e.target.trim())) return []
    if (e.op === 'screenshot' && e.ok && !e.image) return []
    if (e.image && (e.op !== 'screenshot' || e.image.type !== 'image-ref' || !/^[0-9a-f]{64}$/.test(e.image.hash) ||
        e.image.mediaType !== 'image/png' || !Number.isSafeInteger(e.image.bytes) || e.image.bytes <= 0)) return []
    if (!e.ok) status = 'failed'
    else if (e.op === 'assert' && e.target.trim()) status = 'passed'
    else if (['click', 'fill', 'press', 'scroll'].includes(e.op)) status = 'unverified'
  }
  return p.status === status ? [p] : []
}
