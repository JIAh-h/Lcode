function* service(ctx, api, method) {
  if (api !== 'git.changes' || method !== 'list') throw Error('未知服务')
  const changes = yield { op: 'git', value: 'status' }
  return { count: changes.count, summary: changes.summary || '工作区没有待提交的变更' }
}
