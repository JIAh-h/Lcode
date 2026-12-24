/** Transient browser frames. Only explicit screenshot steps become session attachments. */
export type BrowserPreview = {
  sessionId: string
  callId: string
  target: string
  mobile: boolean
  total: number
  index: number
  op?: string
  label?: string
  frame?: string
  point?: { x: number; y: number }
  done?: 'passed' | 'failed' | 'unverified' | 'stopped'
}
