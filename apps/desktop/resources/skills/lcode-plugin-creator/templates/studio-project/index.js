function* service(ctx, api, method) {
  if (api !== 'project.checks' || method !== 'run') throw Error('未知服务')
  const report = yield { op: 'check', value: 'node --test' }
  const status = report.status === 'failed' ? '测试失败，退出码 ' + report.exitCode
    : report.status === 'empty' ? '未发现有效测试，请核实' : '测试通过'
  return { status: 'node --test · ' + status }
}
