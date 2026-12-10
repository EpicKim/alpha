import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import type { Workflow } from '../shared/types'
import { A2AServer } from './a2a-server'
import { InputRequired } from './clarification'
import { HttpError, json, validateRequest } from './http'
import { TestRunner as Runner } from './runner-fixture'
import { Store } from './store'

const flow: Workflow = {
  id: 'review', name: '复查', description: '复查结果', updatedAt: '', edges: [],
  subagents: [{ id: 'check', agentAlias: '核查', agent: 'pi', prompt: '检查材料', position: { x: 0, y: 0 } }],
}
const message = { kind: 'message', role: 'user', messageId: 'msg', contextId: 'shared-context',
  parts: [{ kind: 'text', text: '请复查' }, { kind: 'data', data: { artifact: { parts: [{kind: 'text', text: '前序结论'}] } } }],
}

async function fixture(t: TestContext, execute: ConstructorParameters<typeof Runner>[1]) {
  const directory = await mkdtemp(join(tmpdir(), 'alpha-a2a-test-'))
  const store = new Store(directory, [flow, { ...flow, id: 'publish' }, { ...flow, id: 'draft', subagents: [] }])
  const runner = new Runner(store, execute)
  let a2a = new A2AServer(store, runner)
  const http = createServer(async (req, res) => {
    try {
      if (!await a2a.handle(req, res, validateRequest(req))) json(res, 404, {})
    } catch (err) {
      json(res, err instanceof HttpError ? err.status : 500, {})
    }
  })
  http.listen(0, '127.0.0.1')
  await once(http, 'listening')
  const origin = 'http://127.0.0.1:' + (http.address() as AddressInfo).port
  const route = origin + '/api/a2a'
  async function rpc(method: string, params: object, endpoint = route + '/review') {
    const response = await fetch(endpoint, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    })
    assert.equal(response.status, 200)
    const reply = await response.json()
    assert.equal(reply.jsonrpc, '2.0')
    assert.equal(reply.id, 1)
    return reply
  }
  t.after(async () => {
    runner.cancelAll()
    await new Promise<void>(resolve => http.close(() => resolve()))
    store.close()
    await rm(directory, { recursive: true, force: true })
  })
  return { store, runner, origin, route, rpc, useReader: (reader: Store) => { a2a = new A2AServer(reader, new Runner(reader, execute)) } }
}

test('A2A discovery, blocking dispatch, correlated artifacts and durable idempotent results', async t => {
  let count = 0
  const { store, origin, route, rpc, useReader } = await fixture(t, async args => {
    count++
    assert.equal(args.handoff?.contextId, 'shared-context')
    assert.match(args.prompt, /请复查/)
    assert.match(args.prompt, /前序结论/)
    return '核查完成'
  })
  const catalog = await (await fetch(origin + '/.well-known/agent-card.json')).json()
  assert.equal(catalog.protocolVersion, '0.3.0')
  assert.deepEqual(catalog.skills.map((skill: { id: string }) => skill.id).sort(), ['publish', 'review'])
  const card = await (await fetch(route + '/review/.well-known/agent-card.json')).json()
  assert.equal(card.url, route + '/review')
  const params = { message, configuration: { blocking: true, historyLength: 1 }, metadata: { workflowId: 'review' } }
  const [a, b] = await Promise.all([rpc('message/send', params, catalog.url), rpc('message/send', params, card.url)])
  assert.equal(a.result.id, b.result.id)
  assert.equal(a.result.status.state, 'completed')
  assert.equal(a.result.contextId, 'shared-context')
  assert.equal(a.result.status.message.parts[0].text, store.run(a.result.id).report)
  assert.equal(a.result.artifacts[0].parts[0].text, '核查完成')
  assert.equal(a.result.history[0].messageId, 'msg')
  assert.equal(count, 1)
  store.delete('review')
  const remaining = await (await fetch(origin + '/.well-known/agent-card.json')).json()
  assert.deepEqual(remaining.skills.map((skill: { id: string }) => skill.id), ['publish'])
  assert.equal((await fetch(route + '/review/.well-known/agent-card.json')).status, 404)
  const fresh = await rpc('message/send', { message: { ...message, messageId: 'after-deletion' } })
  assert.match(fresh.error.message, /工作流不存在/)
  assert.equal(store.runs().length, 1)
  const reopened = new Store(store.directory, [])
  try {
    assert.equal(reopened.hasRun(a.result.id), false)
    useReader(reopened)
    const replay = await rpc('message/send', params, catalog.url)
    assert.deepEqual(replay.result, a.result)
    assert.equal(count, 1)
  } finally { useReader(store); reopened.close() }
  const repeated = await rpc('message/send', { message })
  assert.equal(repeated.result.id, a.result.id)
  const retrieved = await rpc('tasks/get', { id: a.result.id })
  assert.equal(retrieved.result.history, undefined)
  assert.deepEqual(retrieved.result.artifacts, a.result.artifacts)
  assert.equal((await rpc('message/send', { message: { ...message, contextId: 'different' } })).error.code, -32602)
  assert.equal((await rpc('tasks/get', { id: a.result.id }, route + '/publish')).error.code, -32001)
  assert.equal((await rpc('tasks/cancel', { id: a.result.id })).error.code, -32002)
})

test('nonblocking handoffs can be canceled, unrelated local runs are scoped out and recursive calls fail', async t => {
  const { runner, route, rpc } = await fixture(t, ({ signal }) => new Promise<string>(resolve =>
    signal.addEventListener('abort', () => resolve('late'), { once: true }),
  ))
  const parent = runner.start(flow, '')
  const parentMetadata = { runId: parent.id, workflowId: 'review' }
  assert.equal((await rpc('tasks/get', { id: parent.id })).error.code, -32001)
  const delegated = { ...message, contextId: parent.id, metadata: parentMetadata }
  assert.equal((await rpc('message/send', { message: delegated })).error.code, -32602)
  const child = (await rpc('message/send', { message: delegated }, route + '/publish')).result
  assert.ok(['submitted', 'working'].includes(child.status.state))
  const recursive = { ...delegated, messageId: 'cycle', metadata: { runId: child.id, workflowId: 'publish' } }
  assert.equal((await rpc('message/send', { message: recursive })).error.code, -32602)
  const independent = (await rpc('message/send', { message: { ...message, messageId: 'independent', contextId: parent.id } })).result
  assert.ok(independent.id)
  assert.equal((await rpc('tasks/cancel', { id: child.id }, route)).result.status.state, 'canceled')
  assert.equal((await rpc('tasks/get', { id: child.id }, route + '/publish')).result.status.state, 'canceled')
})

test('invalid JSON-RPC, unsupported parts, errors and failed runs get protocol responses', async t => {
  const { route, rpc } = await fixture(t, async () => { throw new Error('复查环境不可用') })
  const post = (body: string, headers: Record<string, string> = {}) => fetch(route + '/review', {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body,
  })
  const malformed = await (await post('{')).json()
  assert.deepEqual([malformed.id, malformed.error.code], [null, -32700])
  assert.equal((await (await post('[]')).json()).error.code, -32600)
  assert.equal((await post('{}', { Origin: 'https://example.test' })).status, 403)
  assert.equal((await rpc('message/stream', {})).error.code, -32601)
  assert.equal((await rpc('tasks/get', { id: 'missing' })).error.code, -32001)
  assert.equal((await rpc('message/send', { message: { ...message, parts: [{kind: 'file', file: { uri: 'file:///tmp/file' }}] } })).error.code, -32005)
  const { result } = await rpc('message/send', { message, configuration: { blocking: true } })
  assert.equal(result.status.state, 'failed')
  assert.match(result.status.message.parts[0].text, /复查环境不可用/)
})

test('after workflow deletion a retried answer continues the waiting A2A task once', async t => {
  let calls = 0
  const { rpc, route, store } = await fixture(t, async ({ prompt }) => {
    if (++calls === 1) throw new InputRequired('需要生成哪种格式？')
    assert.match(prompt, /CSV/)
    return '已生成 CSV'
  })
  const configuration = { blocking: true, historyLength: 3 }
  const { result: paused } = await rpc('message/send', { message, configuration })
  assert.equal(paused.status.state, 'input-required')
  assert.equal(paused.status.message.parts[0].text, '需要生成哪种格式？')
  store.delete(flow.id)
  const reply = { ...message, taskId: paused.id, messageId: 'reply', metadata: paused.status.message.metadata,
    parts: [{ kind: 'text', text: 'CSV' }] }
  assert.equal((await rpc('message/send', { message: { ...reply, contextId: 'other' } })).error.code, -32602)
  const [a, b] = await Promise.all([route, route + '/review'].map(endpoint =>
    rpc('message/send', { message: reply, configuration }, endpoint)))
  for (const { result } of [a, b]) {
    assert.equal(result.id, paused.id)
    assert.equal(result.status.state, 'completed')
    assert.deepEqual(result.history.map((item: { messageId: string }) => item.messageId),
      ['msg', paused.status.message.messageId, 'reply'])
  }
  assert.equal(calls, 2)
})
