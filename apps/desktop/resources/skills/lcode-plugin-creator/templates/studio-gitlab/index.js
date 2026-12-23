function* service(ctx, api, method, input) {
  if (api !== 'hosting.release' || method !== 'draft') throw Error('未知服务')
  const draft = 'GitLab · 本地草稿（未发布）\n\n## ' + input.title +
    '\n\n### 变更说明\n' + input.summary + '\n\n### 项目验证\n' + input.status
  return { draft }
}
