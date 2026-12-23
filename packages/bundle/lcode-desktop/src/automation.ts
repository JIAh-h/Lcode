import { Automation } from '@lcode/automation-local'
import type { AgentRuntime } from './agent-runtime.ts'

export function createAutomation(rt: AgentRuntime, clock?: () => number) {
  return new Automation({
    home: rt.services.home,
    shell: rt.ctx.get('shell'),
    studio: rt.plugins.studio,
    enabledPlugins: () => rt.plugins.list().filter(p => p.state === 'enabled').map(p => p.id + '@' + p.version),
    readOnly: () => rt.ctx.get('permissionPresets').get() === '只读',
  }, clock)
}
