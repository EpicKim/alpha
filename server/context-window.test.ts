import assert from 'node:assert/strict'
import test from 'node:test'
import { applyUsage, contextRequestText, describeContext } from './context-window'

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
