function render({ slot, config, storage }) {
  const nodes = slot === 'conversation.top'
    ? [{ type: 'button', action: 'run', label: '检查当前项目 · ' + (config.test ?? 'node --test') + (config.types === false ? '' : ' + 类型检查') }]
    : [{ type: 'select', key: 'test', label: '测试命令', value: config.test ?? 'node --test', options: ['node --test', 'pnpm test'] },
       { type: 'toggle', key: 'types', label: '同时执行 pnpm run typecheck', value: config.types ?? true },
       { type: 'text', label: '在已信任的会话中执行。每条命令都需要授权。' }]
  if (storage.last) nodes.push({ type: 'text', label: '上次检查记录（非当前验收结果） · ' + storage.last })
  return { nodes }
}
function* action({ config }, name) {
  if (name !== 'run') return
  const commands = [config.test ?? 'node --test']
  if (config.types !== false) commands.push('pnpm run typecheck')
  const reports = []
  for (const command of commands) {
    const r = yield { op: 'check', value: command }
    const summary = command + (r.exitCode === 0 ? (r.empty ? ' 没有有效测试，待验证' : ' 通过') : ' 失败，退出码 ' + r.exitCode)
    yield { op: 'save', value: { last: summary } }
    reports.push(summary + (r.exitCode === 0 ? '' : '\n' + (r.stderr + '\n' + r.stdout).trim().slice(-2400)))
    if (r.exitCode !== 0 || r.empty) break
  }
  return reports.join('\n')
}
