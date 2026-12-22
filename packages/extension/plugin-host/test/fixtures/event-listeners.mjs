export async function activate(ctx) {
  const events = []
  await ctx.on('demo/one', () => events.push('A'))
  await ctx.on('demo/one', () => events.push('B'))
  await ctx.registerTool({
    name: 'demo/status',
    card: 'read',
    description: 'status',
    inputSchema: { type: 'object', properties: {} },
  }, async (_, call) => ({ events, cancellable: call.signal instanceof AbortSignal }))
}
