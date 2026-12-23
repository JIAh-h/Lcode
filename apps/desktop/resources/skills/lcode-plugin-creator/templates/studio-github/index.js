function* service(ctx, api, method, input) {
  if (api !== 'hosting.release' || method !== 'draft') throw Error('未知服务')
  const draft = 'GitHub · 本地草稿（未发布）\n\n## ' + input.title +
    '\n\n### What’s changed\n' + input.summary + '\n\n### 项目验证\n' + input.status
  return { draft }
}
