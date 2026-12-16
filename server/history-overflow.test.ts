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
  const call = (name: string, args: object, promptTokens = 0) => sse(chunk({ tool_calls: [{ index: 0, id: 'call-' + name, type: 'function',
    function: { name, arguments: JSON.stringify(args) } }] }, 'tool_calls') + (promptTokens ?
      'data: ' + JSON.stringify({ choices: [], usage: { prompt_tokens: promptTokens, completion_tokens: 20 } }) + '\n\n' : ''))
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
  const run = (withHistory: boolean | 'after-compact' = true) => liveManager.run(live, () => executeManagerTask('pi', '当前提问', directory, AbortSignal.timeout(10000), {
    chatId: 'chat', browserTools: [], desktopFactory: () => [], onText: delta => text.push(delta),
    history: {
      replay: (_recipient, _model, active) => {
        if (!withHistory || (withHistory === 'after-compact' && !JSON.stringify(active.messages).includes('historySummary'))) return []
        return [{ role: 'user', content: 'optional-private-previous-material', timestamp: 1 }]
      },
      record: (_recipient, _message, results) => recorded.push(...results.map(result => result.toolName)),
    },
  }))
  responses = [() => call('read', { path: 'current.txt' }), error, () => call('write', { path: 'result.txt', content: 'done' }), () => sse(chunk({ content: 'OK' }, 'stop') +
    'data: ' + JSON.stringify({ choices: [], usage: { prompt_tokens: 512, completion_tokens: 2, prompt_tokens_details: { cached_tokens: 128 } } }) + '\n\n')]
  assert.equal(await run(), 'OK')
  assert.deepEqual(recorded, ['read', 'write'])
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
  assert.ok(latest.items.some(item => item.kind === 'files' && item.name === 'read'))
  assert.doesNotMatch(JSON.stringify(snapshots), /optional-private-previous-material|current-tool-result|fixture-key/)

  const answer = (content: string) => () => sse(chunk({ content }, 'stop'))
  requests.length = recorded.length = text.length = 0
  responses = [() => call('read', { path: 'current.txt' }), error, answer('已读取文件'),
    () => call('write', { path: 'result.txt', content: 'done' }), answer('完成')]
  assert.equal(await run(false), '完成')
  assert.deepEqual(recorded, ['read', 'write'])
  assert.equal(text.join(''), '完成')
  assert.equal(requests.length, 5)
  assert.match(JSON.stringify(requests[2]), /current-tool-result/)
  assert.ok(!('tools' in requests[2]))
  for (const request of requests.slice(3)) {
    const data = JSON.stringify(request.messages)
    assert.match(data, /已读取文件/)
    assert.match(data, /当前提问/)
    assert.doesNotMatch(data, /current-tool-result/)
  }

  requests.length = recorded.length = 0
  await writeFile(join(directory, 'long.txt'), 'start-log' + 'a'.repeat(32000) + 'end-log')
  responses = [() => call('read', { path: 'long.txt' }), answer('日志摘要'), answer('完成')]
  assert.equal(await run(), '完成')
  assert.deepEqual(recorded, ['read'])
  assert.equal(requests.length, 3)
  assert.match(JSON.stringify(requests[1]), /start-log.*end-log/)
  assert.ok(JSON.stringify(requests[1]).length < 8192)
  assert.match(JSON.stringify(requests[2]), /日志摘要/)
  assert.doesNotMatch(JSON.stringify(requests[2]), /start-log/)

  requests.length = recorded.length = 0
  responses = [() => call('read', { path: 'current.txt' }),
    () => call('write', { path: 'result.txt', content: 'done' }, 7800), answer('读取摘要'), answer('完成')]
  assert.equal(await run(false), '完成')
  assert.deepEqual(recorded, ['read', 'write'])
  assert.equal(requests.length, 4)
  assert.match(JSON.stringify(requests[2]), /current-tool-result/)
  const compacted = JSON.stringify(requests[3].messages)
  assert.match(compacted, /读取摘要/)
  assert.doesNotMatch(compacted, /current-tool-result/)
  assert.deepEqual(requests[3].messages.slice(-2).map(message => message.role), ['assistant', 'tool'])

  // A smaller projection must not cause history that didn't fit the rejected
  // request to be pulled back into its one recovery attempt.
  requests.length = recorded.length = 0
  responses = [() => call('read', { path: 'current.txt' }), error, answer('已读取文件'), answer('完成')]
  assert.equal(await run('after-compact'), '完成')
  assert.equal(requests.length, 4)
  assert.doesNotMatch(JSON.stringify(requests[3]), /optional-private-previous-material/)

  requests.length = recorded.length = 0
  const prior = '上轮摘要'.repeat(250)
  responses = [() => call('read', { path: 'long.txt' }), answer(prior),
    () => call('read', { path: 'long.txt' }), error, answer('合并摘要'), answer('完成')]
  assert.equal(await run(false), '完成')
  assert.equal(requests.length, 6)
  assert.deepEqual(recorded, ['read', 'read'])
  const firstSummary = String(requests[3].messages.at(-1)!.content)
  const smallerSummary = String(requests[4].messages.at(-1)!.content)
  assert.equal(JSON.parse(firstSummary).previousSummary, prior)
  assert.ok(Buffer.byteLength(firstSummary) + 1638 < 8192)
  assert.ok(Buffer.byteLength(smallerSummary) < Buffer.byteLength(firstSummary))
  assert.equal(JSON.parse(smallerSummary).previousSummary, prior)
  assert.match(JSON.stringify(requests[5]), /合并摘要/)
  assert.doesNotMatch(JSON.stringify(requests[5]), /上轮摘要|start-log/)

  snapshots.length = 0
  responses = [() => {
    live.choice = { agent: 'pi', source: 'codex', model: 'second-model' }
    return call('write', { path: 'result.txt', content: 'done' })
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
