import assert from 'node:assert/strict'
import test from 'node:test'
import { applyUsage, capturePrefix, contextRequestText, describeContext } from './context-window'

test('item details stay with their request and chat, outside the persisted snapshot', () => {
  const capture = (body: string) => describeContext({
    systemPrompt: '项目约定\n系统正文',
    messages: [{ role: 'user', content: body, timestamp: 0 }],
  }, 'model', 64000, '项目约定', '', { chatId: 'one', redact: text => text.replaceAll('secret', '[隐藏]') })

  const first = capture('第一条 secret')
  const second = capture('第二条')
  const measured = applyUsage(first, { input: 20, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 20,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } })
  const read = (chat: string, id: string) => contextRequestText(chat, id)?.items.get('chat/第 1 轮')
  assert.deepEqual(read('one', measured.detailId!), ['用户\n第一条 [隐藏]'])
  assert.deepEqual(read('one', second.detailId!), ['用户\n第二条'])
  assert.equal(read('two', first.detailId!), undefined)
  assert.deepEqual(contextRequestText('one', first.detailId!)?.items.get('system/Agent 提示词'), ['\n系统正文'])
  assert.doesNotMatch(JSON.stringify(measured), /secret|第一条|系统正文/)
  for (let i = 0; i < 9; i++) capture('新请求')
  assert.equal(read('one', first.detailId!), undefined)
  assert.deepEqual(read('one', second.detailId!), ['用户\n第二条'])
})

test('prefix comparison distinguishes chat routes, system, tools, settings and the first changed input', () => {
  const chat = 'prefix-test'
  const body = { instructions: 'private', tools: [{ name: 'a' }], input: ['one', 'two'] }
  const compare = (patch: object = {}, session = 'model-a') => capturePrefix(chat, session, { ...body, ...patch })!()
  assert.equal(compare(), undefined)
  capturePrefix(chat, 'model-a', { ...body, input: [] }) // rejected request
  assert.equal(compare({ input: ['one', 'two', 'three'] }), 'unchanged')
  assert.equal(compare(), 3)
  assert.equal(compare({ input: ['one', 'changed'] }), 2)
  assert.equal(compare({ tools: [] }), 'tools')
  assert.equal(compare({ instructions: 'changed' }), 'system')
  assert.equal(compare(), 'system')
  assert.equal(compare({ reasoning: { effort: 'high' } }), 'settings')
  assert.equal(compare({}, 'model-b'), 'route')
  const inline = (text: string) => capturePrefix('another', 'model-a', { messages: [{ role: 'developer', content: text }] })!()
  assert.equal(inline('first'), undefined)
  assert.equal(inline('second'), 'system')
})

test('prefix comparison detects effort and thinking changes in provider-specific settings', () => {
  const compare = (chat: string, settings: object) => capturePrefix(chat, 'session', { messages: [], ...settings })!()
  const adaptive = (effort: string) => ({ thinking: { type: 'adaptive' }, output_config: { effort } })
  assert.equal(compare('adaptive', adaptive('low')), undefined)
  assert.equal(compare('adaptive', adaptive('high')), 'settings')
  assert.equal(compare('adaptive', adaptive('high')), 'unchanged')
  assert.equal(compare('thinking', { enable_thinking: false }), undefined)
  assert.equal(compare('thinking', { enable_thinking: true }), 'settings')
  assert.equal(compare('template', { chat_template_kwargs: { enable_thinking: false } }), undefined)
  assert.equal(compare('template', { chat_template_kwargs: { enable_thinking: true } }), 'settings')
})

test('moving an Anthropic cache breakpoint keeps message content stable without masking changed tool arguments', () => {
  const control = { type: 'ephemeral' }
  const first = { role: 'user', content: [{ type: 'text', text: 'question', cache_control: control }] }
  const compare = (messages: unknown[]) => capturePrefix('anthropic', 'session', { messages })!()
  assert.equal(compare([first]), undefined)
  const question = { role: 'user', content: 'question' }
  const call = (value: string) => ({ role: 'assistant', content: [{ type: 'tool_use', input: { cache_control: value } }] })
  const output = { type: 'tool_result', content: 'done' }
  const result = { role: 'user', content: [{ ...output, cache_control: control }] }
  assert.equal(compare([question, call('one'), result]), 'unchanged')
  assert.deepEqual(first.content[0].cache_control, control)
  assert.equal(compare([question, call('one'), { role: 'user', content: [output] }, first]), 'unchanged')
  assert.equal(compare([question, call('two'), result]), 2)
})
