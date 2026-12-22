// 按模型配置每百万 token 单价。未配置的模型保留用量，绝不按零费用处理。
function calculate({ usage, config }) {
  let prices
  try { prices = JSON.parse(config.prices ?? '{}') } catch { return { error: '请检查费率 JSON 格式' } }
  if (!prices || typeof prices !== 'object' || Array.isArray(prices)) return { error: '请使用模型名到三个单价的 JSON 对象' }
  let sum = 0, unknown = false
  const rows = usage.map(r => {
    const rate = prices?.[r.model] ?? prices?.['*']
    const valid = Array.isArray(rate) && rate.length === 3 && rate.every(v => Number.isFinite(v) && v >= 0)
    const hits = Math.min(r.input, r.cached)
    const cost = valid ? ((r.input - hits) * rate[0] + hits * rate[1] + r.output * rate[2]) / 1e6 : undefined
    if (valid) sum += cost
    if (!valid || r.missing) unknown = true
    return { type: 'stat', label: r.model, value: (r.input + r.output) + ' tok · ' + (valid ? '¥' + cost.toFixed(4) : '费用未知') }
  })
  return { rows, sum, unknown, over: sum >= (config.budget ?? 10) }
}
function render(ctx) {
  const { slot, config, today } = ctx
  const nodes = []
  if (slot === 'settings.section') nodes.push(
    { type: 'number', key: 'budget', label: '每日提醒阈值（元）', min: 0.0001, max: 100000, step: 0.0001, value: config.budget ?? 10 },
    { type: 'text', label: '按模型设置每百万未命中输入、缓存输入、输出单价。示例 {"*":[2,0.04,8]}，星号代表默认费率。' },
    { type: 'input', key: 'prices', label: '模型费率 JSON', value: config.prices ?? '{}' })
  const result = calculate(ctx)
  if (result.error) return { nodes: [...nodes, { type: 'notice', label: result.error }] }
  if (!result.rows.length) nodes.push({ type: 'text', label: today + ' 暂无会话用量' })
  else nodes.push(...result.rows.slice(0, 39), { type: 'stat', label: '已统计费用', value: '¥' + result.sum.toFixed(4) })
  if (result.rows.length > 39) nodes.push({ type: 'text', label: '仅展示前 39 个模型，合计包含所有模型' })
  if (result.unknown) nodes.push({ type: 'notice', label: '部分费率或用量缺失，合计不完整' })
  if (result.over) nodes.unshift({ type: 'notice', label: '已达到每日费用提醒阈值' })
  if (slot === 'settings.section') nodes.push({ type: 'button', label: '发送费用摘要通知', action: 'notify' })
  return { nodes }
}
function* action(ctx, name) {
  if (name === 'summary') return render({ ...ctx, slot: 'sidebar.bottom' }).nodes.map(n => [n.label, n.value].filter(Boolean).join(' ')).join('\n')
  const result = calculate(ctx)
  if (result.error) return result.error
  if (name === 'notify') yield { op: 'notify', value: '今日已统计 ¥' + result.sum.toFixed(4) + (result.unknown ? '（部分未统计）' : '') }
  return '已请求系统通知'
}
