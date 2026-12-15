import { describe, expect, it } from 'vitest'
import { sandboxPolicyOf, webNetworkPolicyOf, withSandboxPolicy, withWebNetworkPolicy } from './types.ts'

describe('执行 scope 的策略边界', () => {
  it('只接受有效沙箱档位和非空路径，非布尔的联网许可不生效', () => {
    const base = { mode: 'danger-full-access' as const, workspaceRoot: '/project' }
    expect(sandboxPolicyOf(withSandboxPolicy(undefined, base))).toEqual(base)
    expect(sandboxPolicyOf({ sandboxPolicy: { ...base, allowNetwork: 'yes' } })).toEqual(base)
    for (const invalid of [{ mode: 'bad' }, { workspaceRoot: '' }, { workspaceRoot: 1 }]) {
      expect(sandboxPolicyOf({ sandboxPolicy: { ...base, ...invalid } })).toBeUndefined()
    }
  })

  it('两个主机列表必须都是字符串数组，拒绝部分损坏的授权', () => {
    const policy = { approvedHosts: ['example.org'], allowlistedHosts: [] }
    expect(webNetworkPolicyOf(withWebNetworkPolicy(null, policy))).toEqual(policy)
    expect(webNetworkPolicyOf({})).toBeUndefined()
    for (const invalid of [{ approvedHosts: 'a' }, { allowlistedHosts: [false] }]) {
      expect(webNetworkPolicyOf({ webNetworkPolicy: { ...policy, ...invalid } })).toBeUndefined()
    }
  })
})
