function render(ctx) {
  return { nodes: ctx.slot === 'conversation.top'
    ? [{ type: 'button', label: '生成本地发布草稿', action: 'draft' }]
    : [{ type: 'text', label: '读取工作区 Git 变更，运行 node --test，由选定的平台生成草稿。不会推送或发布。' }] }
}

function* action(ctx, name) {
  if (name !== 'draft') throw Error('未知动作')
  const changes = yield { op: 'service', service: 'git.changes', method: 'list', input: {} }
  const checks = yield { op: 'service', service: 'project.checks', method: 'run', input: {} }
  const result = yield { op: 'service', service: 'hosting.release', method: 'draft',
    input: { title: (ctx.input || '本次更新') + ' · ' + changes.count + ' 个变更文件',
      summary: changes.summary, status: checks.status } }
  return result.draft
}
