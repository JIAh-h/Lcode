import { createContext, useEffect, useState } from 'react'

export interface UpdateState {
  readonly status: 'idle' | 'checking' | 'available' | 'not-available' | 'downloading' | 'downloaded' | 'installing' | 'error'
  readonly version?: string
  readonly percent?: number
  readonly error?: string
  readonly canInstall: boolean
}

const initial: UpdateState = { status: 'idle', canInstall: false }
export const UpdateContext = createContext(initial)

export function hasUpdate(state: UpdateState): boolean {
  return ['available', 'downloading', 'downloaded'].includes(state.status)
}

// 主进程会广播每次状态变化，包括手动检查的结果。只在外壳挂载时读取一次快照。
export function useAppUpdate(): UpdateState {
  const [state, setState] = useState(initial)
  useEffect(() => {
    const api = window.lcode?.update
    if (!api) return
    let acceptSnapshot = true
    const unsubscribe = api.onState(next => {
      acceptSnapshot = false
      setState(next as UpdateState)
    })
    void api.state().then(next => {
      if (acceptSnapshot) setState(next as UpdateState)
    }).catch(() => undefined)
    return () => {
      acceptSnapshot = false
      unsubscribe()
    }
  }, [])
  return state
}
