import assert from 'node:assert/strict'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import type { ContextSnapshot } from '../shared/context-window'
import { executeManagerTask } from './agents'
import { liveManager, type LiveManager } from './live-agent'

test('normal alpha retries a rejected model step without replaying previous history or redoing its tools', async t => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'alpha-overflow-')))
  const previousDir = process.env.ALPHA_DATA_DIR
  process.env.ALPHA_DATA_DIR = directory
  t.after(async () => {
    if (previousDir === undefined) delete process.env.ALPHA_DATA_DIR
    else process.env.ALPHA_DATA_DIR = previousDir
    await rm(directory, { recursive: true, force: true })
  })
  const id = 'overflow-model'
  await writeFile(join(directory, 'pi.json'), JSON.stringify({ version: 2, defaultSource: 'codex', configs: [{
    version: 1, source: 'codex', importedModels: [{ id: 'second-model', efforts: [], contextWindow: 32768 }], key: 'fixture-key', thinkingLevel: 'off',
    model: { id, name: id, api: 'openai-completions', provider: 'openai', baseUrl: 'http://127.0.0.1:5566/test-model/v1',
      reasoning: false, input: ['text'], contextWindow: 8192, maxTokens: 2048, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
  }] }))
  await writeFile(join(directory, 'current.txt'), 'current-tool-result')

  const overflow = 'Your input exceeds the context window of this model'
  const snapshots: ContextSnapshot[] = []
  const live: LiveManager = { onContext: snapshot => snapshots.push(snapshot), choice: { agent: 'pi', source: 'codex', model: id } }
  const error = () => Response.json({ error: { message: overflow } }, { status: 400 })
  const chunk = (delta: object, finish_reason: string) => 'data: ' + JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] }) + '\n\n'
  const sse = (chunks: string) => new Response(chunks + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })
  const call = (name: string, args: object) => sse(chunk({ tool_calls: [{ index: 0, id: 'call-' + name, type: 'function',
    function: { name, arguments: JSON.stringify(args) } }] }, 'tool_calls'))
  let responses: (() => Response)[] = []
  const requests: { model: string; messages: { role: string; content: unknown }[] }[] = []
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    assert.ok(request.url.endsWith('/test-model/v1/chat/completions'))
    requests.push(await request.json())
    const respond = responses.shift()
    assert.ok(respond, 'unexpected provider request')
    return respond()
  })
  const recorded: string[] = [], text: string[] = []
  const run = () => liveManager.run(live, () => executeManagerTask('pi', '当前提问', directory, AbortSignal.timeout(10000), {
    chatId: 'chat', browserTools: [], desktopFactory: () => [], onText: delta => text.push(delta),
    history: {
      replay: () => [{ role: 'user', content: 'optional-private-previous-material', timestamp: 1 }],
      record: (_recipient, _message, results) => recorded.push(...results.map(result => result.toolName)),
    },
  }))
  responses = [() => call('read_file', { path: 'current.txt' }), error, () => call('write_file', { path: 'result.txt', content: 'done' }), () => sse(chunk({ content: 'OK' }, 'stop') +
    'data: ' + JSON.stringify({ choices: [], usage: { prompt_tokens: 512, completion_tokens: 2, prompt_tokens_details: { cached_tokens: 128 } } }) + '\n\n')]
  assert.equal(await run(), 'OK')
  assert.deepEqual(recorded, ['read_file', 'write_file'])
  assert.deepEqual(requests.map(request => request.model), Array(4).fill(id))
  for (const [index, request] of requests.entries()) {
    const data = JSON.stringify(request.messages)
    assert.equal(data.includes('optional-private-previous-material'), index < 2)
    assert.equal(data.includes('current-tool-result'), index > 0)
    assert.equal(data.includes('历史记录因容量限制已省略'), index >= 2)
    assert.match(data, /当前提问/)
  }
  assert.equal(text.join(''), 'OK')
  assert.equal(snapshots.filter(s => !s.measured).length, 4)
  const latest = snapshots.at(-1)!
  assert.equal(latest.measured, true)
  assert.equal(latest.used, 512)
  assert.equal(latest.cacheRead, 128)
  assert.equal(latest.capacity, 8192)
  assert.equal(latest.items.reduce((sum, item) => sum + item.tokens, 0), latest.used)
  assert.ok(latest.items.some(item => item.kind === 'files' && item.name === 'read_file'))
  assert.doesNotMatch(JSON.stringify(snapshots), /optional-private-previous-material|current-tool-result|fixture-key/)

  snapshots.length = 0
  responses = [() => {
    live.choice = { agent: 'pi', source: 'codex', model: 'second-model' }
    return call('write_file', { path: 'result.txt', content: 'done' })
  }, () => sse(chunk({ content: '切换完成' }, 'stop'))]
  assert.equal(await run(), '切换完成')
  assert.deepEqual(snapshots.filter(s => !s.measured).map(s => [s.model, s.capacity]), [[id, 8192], ['second-model', 32768]])
  live.choice = { agent: 'pi', source: 'codex', model: id }

  requests.length = 0
  responses = [error, error]
  await assert.rejects(run)
  assert.equal(requests.length, 2, 'retry is bounded when the active turn alone still exceeds the context window')

  requests.length = 0
  text.length = 0
  responses = [() => sse(chunk({ content: 'partial text' }, '') + 'data: ' + JSON.stringify({ error: { message: overflow } }) + '\n\n')]
  await assert.rejects(run)
  assert.equal(requests.length, 1)
  assert.equal(text.join(''), 'partial text')

  requests.length = 0
  responses = [() => {
    live.choice = { agent: 'pi', source: 'codex', model: 'changed' }
    return error()
  }]
  await assert.rejects(run)
  assert.equal(requests.length, 1, 'a retry must not cross a live recipient change')
})
