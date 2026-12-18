import { syncWindowOverlayTheme } from './overlayTheme.ts'

export const accents = ['#2563EB', '#7C3AED', '#0D9488', '#D97706'] as const
export const fonts = ['JetBrains Mono', 'SF Mono', 'Consolas', '系统默认'] as const
export const themes = ['light', 'dark', 'system'] as const
const sizes = ['小', '标准', '大'] as const
function choice<T extends string>(values: readonly T[], value: unknown, fallback: T): T {
  return values.find(item => item === value) ?? fallback
}
export function preferences(value: unknown) {
  const data = (value ?? {}) as Record<string, unknown>
  return {
    theme: choice(themes, data.theme, 'light'),
    accent: choice(accents, data.accent, accents[0]),
    mono: choice(fonts, data.mono, fonts[0]),
    size: choice(sizes, data.size, '标准'),
    cb: data.cb === true,
    name: typeof data.name === 'string' ? data.name.trim().slice(0, 40) : '',
  }
}
const key = 'lcode.appearance'
let current = preferences(null)
export function appearance() { return current }
function apply() {
  const root = document.documentElement
  const dark = current.theme === 'system' ? matchMedia('(prefers-color-scheme: dark)').matches : current.theme === 'dark'
  const theme = dark ? 'dark' : 'light'
  root.dataset.theme = theme
  root.dataset.cb = current.cb ? 'on' : 'off'
  root.dataset.fs = current.size === '小' ? 'sm' : current.size === '大' ? 'lg' : ''
  root.style.setProperty('--personal-accent', current.accent)
  root.dataset.accent = current.accent === accents[0] ? 'default' : 'custom'
  root.style.setProperty('--font-mono', (current.mono === '系统默认' ? '' : '"' + current.mono + '", ') + 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace')
  syncWindowOverlayTheme(theme)
  window.dispatchEvent(new Event('lcode:appearance'))
}
export function setAppearance(patch: Partial<Record<keyof typeof current, string | boolean>>) {
  current = preferences({ ...current, ...patch })
  apply()
  try { localStorage.setItem(key, JSON.stringify(current)) } catch { return false }
  return true
}
export function initAppearance() {
  try { current = preferences(JSON.parse(localStorage.getItem(key) ?? 'null')) } catch { current = preferences(null) }
  apply()
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
    if (current.theme === 'system') apply()
  })
}
