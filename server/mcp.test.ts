import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { executeManagerTask, executeAgent } from './agents'
import { inspectMcp, shutdownMcp, withMcpTools } from './mcp'
import { deleteMcpConfig, mcpConfigs, saveMcpConfig } from './mcp-settings'

async function temporarySettings(t: TestContext) {
  const previous = process.env.ALPHA_DATA_DIR
  const directory = await mkdtemp(join(tmpdir(), 'alpha-mcp-'))
  process.env.ALPHA_DATA_DIR = directory
  t.after(async () => {
    if (previous === undefined) delete process.env.ALPHA_DATA_DIR
    else process.env.ALPHA_DATA_DIR = previous
    await rm(directory, { recursive: true, force: true })
  })
  return directory
}

test('HTTP discovery, assignment, namespacing, calls, revocation and session cleanup', async t => {
  const directory = await temporarySettings(t)
  let cleanups = 0, calls = 0
  let markPending!: () => void
  const pendingCall = new Promise<void>(resolve => { markPending = resolve })
  const server = createServer(async (req, res) => {
    if (req.method === 'DELETE') { cleanups++; res.writeHead(200).end(); return }
    if (req.method !== 'POST') { res.writeHead(405).end(); return }
    let raw = ''
    for await (const chunk of req) raw += chunk
    const rpc = JSON.parse(raw)
    if (rpc.id === undefined) { res.writeHead(202).end(); return }
    res.setHeader('Content-Type', 'application/json')
    let result
    if (rpc.method === 'initialize') {
      res.setHeader('Mcp-Session-Id', 'fixture')
      result = { serverInfo: { name: 'fixture', version: '1' }, protocolVersion: rpc.params.protocolVersion, capabilities: { tools: {} } }
    } else if (rpc.method === 'tools/list') {
      result = { tools: [{ name: rpc.params?.cursor ? 'memory' : 'echo', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } }],
        nextCursor: rpc.params?.cursor ? undefined : 'next' }
    } else {
      calls++
      if (rpc.params.arguments.text === 'pending') { markPending(); return }
      result = { content: [{ type: 'text', text: `${rpc.params.name}:${rpc.params.arguments.text}` }] }
    }
    res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result }))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const target = { workflowId: 'abc', subagentId: 'xyz' }
  const config = saveMcpConfig({ name: 'fixture', manager: true, subagents: [target],
    connection: { type: 'http', url: 'http://127.0.0.1:' + address.port + '/mcp' } })
  const signal = AbortSignal.timeout(10000)
  assert.deepEqual((await inspectMcp(config.id, signal)).map(t => t.name), ['echo', 'memory'])
  const managerNames = await withMcpTools('manager', signal, async tools => tools.map(tool => tool.name))
  assert.match(managerNames[0], /^mcp_echo_/)
  await withMcpTools({ ...target, subagentId: 'other' }, signal, async tools => assert.equal(tools.length, 0))
  // Exercise both product entry points with an actual Pi tool-call turn.
  const advertised: string[][] = []
  const provider = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    const request = JSON.parse(body)
    advertised.push(request.tools.map((tool: { name: string }) => tool.name))
    const instructions = (request.instructions ?? '') + JSON.stringify(request.input.filter((item: { role?: string }) => item.role === 'developer' || item.role === 'system'))
    assert.ok(!instructions.includes('<tools>'))
    const result = request.input.find((item: { type: string }) => item.type === 'function_call_output')
    const item = result
      ? { type: 'message', role: 'assistant', id: 'm1', content: [{ type: 'output_text', text: String(result.output) }] }
      : { type: 'function_call', id: 'f1', call_id: 'c1', name: request.tools.find((tool: { name: string }) => tool.name.startsWith('mcp_echo_'))?.name ?? 'missing_mcp_echo', arguments: '{"text":"from-mcp"}' }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    const event = (type: string, fields: object) => res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...fields }) + '\n\n')
    event('response.created', { response: { id: 'r1' } })
    event('response.output_item.added', { item })
    event('response.output_item.done', { item })
    event('response.completed', { response: { id: 'r1', status: 'completed' } })
    res.end()
  })
  provider.listen(0, '127.0.0.1')
  await once(provider, 'listening')
  t.after(() => { provider.closeAllConnections(); provider.close() })
  const modelAddress = provider.address()
  assert.ok(modelAddress && typeof modelAddress === 'object')
  await writeFile(join(directory, 'pi.json'), JSON.stringify({ version: 2, defaultSource: 'codex', configs: [{
    version: 1, source: 'codex', key: 'fixture', thinkingLevel: 'off', importedModels: [],
    model: { id: 'test', name: 'test', api: 'openai-responses', provider: 'openai', baseUrl: 'http://127.0.0.1:' + modelAddress.port + '/v1',
      reasoning: false, input: ['text'], contextWindow: 32000, maxTokens: 2048, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
  }] }))
  const managerResult = await executeManagerTask('pi', 'call echo', directory, signal, { chatId: 'fixture', browserTools: [] })
  assert.match(managerResult, /from-mcp/)
  const specialistResult = await executeAgent({ agent: 'pi', prompt: 'call echo', cwd: directory, signal, handoff: {
    kind: 'message', role: 'user', messageId: 'test', contextId: 'test', parts: [],
    metadata: { ...target, agentAlias: 'fixture', runId: 'fixture', agent: 'pi' },
  } })
  assert.match(specialistResult, /from-mcp/)
  assert.match(managerNames[1], /^mcp_memory_[a-f0-9]{12}$/)
  for (const names of advertised) {
    assert.equal(names.filter(name => name === 'memory').length, 1)
    assert.ok(names.includes(managerNames[1]))
  }
  await withMcpTools(target, signal, async tools => {
    assert.deepEqual(tools.map(tool => tool.name), managerNames)
    const result = await tools[1].execute('id', { text: 'hello' })
    assert.deepEqual(result.content, [{ type: 'text', text: 'memory:hello' }])
    const stopped = assert.rejects(tools[0].execute('pending', { text: 'pending' }))
    await pendingCall
    const next = saveMcpConfig({ ...config, manager: false, subagents: [] }, config.id)
    await stopped
    assert.throws(() => deleteMcpConfig(config.id, config.revision), /变化/)
    await assert.rejects(tools[0].execute('id', { text: 'revoked' }), /更新/)
    deleteMcpConfig(next.id, next.revision)
  })
  assert.equal(calls, 4)
  assert.equal(cleanups, 5)
  assert.deepEqual(mcpConfigs(), [])
})

test('stdio sessions pass selected environment names and close the child on completion', async t => {
  const dir = await temporarySettings(t)
  const script = join(dir, 'fixture.cjs')
  await writeFile(script, `
    const lines = require('node:readline').createInterface({ input: process.stdin })
    lines.on('line', line => {
      const r = JSON.parse(line)
      if (r.id === undefined) return
      let result
      if (r.method === 'initialize') result = { protocolVersion: r.params.protocolVersion, serverInfo: { name: 'fixture', version: '1' }, capabilities: { tools: {} } }
      if (r.method === 'tools/list') result = { tools: [{ name: 'pid', inputSchema: { type: 'object' } }] }
      if (r.method === 'tools/call') result = { content: [{ type: 'text', text: JSON.stringify([process.pid, process.env.ALPHA_DATA_DIR]) }] }
      console.log(JSON.stringify({ jsonrpc: '2.0', id: r.id, result }))
    })
  `)
  const config = saveMcpConfig({ name: 'fixture', manager: true, subagents: [],
    connection: { type: 'stdio', command: process.execPath, args: [script], env: ['ALPHA_DATA_DIR'] } })
  let pid = 0
  await withMcpTools('manager', AbortSignal.timeout(8000), async tools => {
    const output = (await tools[0].execute('id', {})).content[0]
    assert.equal(output.type, 'text')
    const [childPid, env] = JSON.parse(output.text)
    pid = childPid
    assert.equal(env, dir)
    await shutdownMcp()
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
  })
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
  const broken = saveMcpConfig({ ...config, connection: { type: 'stdio', command: join(dir, 'nonexistent'), args: [], env: [] } }, config.id)
  await assert.rejects(inspectMcp(broken.id, AbortSignal.timeout(2000)), /无法连接/)
  await withMcpTools('manager', AbortSignal.timeout(2000), async (tools, unavailable) => {
    assert.equal(tools.length, 0)
    assert.deepEqual(unavailable, ['fixture'])
  })
})

test('cancelling a stalled HTTP initialization notification closes the connection', async t => {
  await temporarySettings(t)
  const cancellation = new AbortController()
  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const message = JSON.parse(raw)
    if (message.method === 'notifications/initialized') {
      cancellation.abort(new Error('取消测试'))
      return
    }
    res.setHeader('Content-Type', 'application/json')
    res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: {
      serverInfo: { name: 'fixture', version: '1' }, protocolVersion: message.params.protocolVersion, capabilities: { tools: {} },
    } }))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const config = saveMcpConfig({ name: 'stall', manager: true, subagents: [], connection: { type: 'http', url: 'http://127.0.0.1:' + address.port } })
  await assert.rejects(inspectMcp(config.id, cancellation.signal), /取消测试/)
})
