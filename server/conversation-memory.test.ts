import assert from 'node:assert/strict'
import test from 'node:test'
import type { ConversationMemory, ManagerMessage } from '../shared/manager'
import { compactConversation } from './conversation-memory'

const messages: ManagerMessage[] = Array.from({ length: 11 }, (_, i) => ({
  id: String(i), role: i % 2 === 0 ? 'user' : 'assistant',
  text: (i === 0 ? '只在 5566 调试。' : '记录' + i) + 'x'.repeat(7900), createdAt: String(i),
}))
const signal = new AbortController().signal

test('older turns become rolling model summaries while recent turns and the original conversation survive intact', async () => {
  let saved: ConversationMemory | undefined
  let calls = 0
  const { recent } = await compactConversation(messages, undefined, signal, async (_rules, input) => {
    const { previousSummary, transcript } = JSON.parse(input)
    assert.match(previousSummary + transcript, /5566/)
    calls++
    return '用户决定只在 5566 调试。'
  }, memory => { saved = memory })
  assert.ok(calls > 1)
  assert.ok(saved)
  assert.equal(recent[0].id, String(Number(saved.throughId) + 1))
  assert.equal(recent.at(-1), messages.at(-1))
  const next = await compactConversation(messages, saved, signal, async () => assert.fail('already summarized'))
  assert.equal(next.memory, saved)
  assert.deepEqual(next.recent, recent)
  assert.equal(messages.length, 11)
})

test('a failed summary leaves its unprocessed messages available to a retry', async () => {
  let calls = 0
  const partial = await compactConversation(messages, undefined, signal, async () => {
    if (++calls > 1) throw new Error('model offline')
    return '第一次摘要'
  })
  assert.ok(partial.recent.length)
  assert.equal(partial.recent[0].id, partial.memory ? String(Number(partial.memory.throughId) + 1) : '0')
  await assert.rejects(compactConversation(messages, undefined, AbortSignal.abort(), async () => 'unexpected'))
})
