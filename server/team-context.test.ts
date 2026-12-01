import assert from 'node:assert/strict'
import test from 'node:test'
import type { AssistantMessage, ToolResultMessage, UserMessage } from '@mariozechner/pi-ai'
import { markInternalMessage } from './message-source'
import { forkContext, reportUpdateText } from './team-context'

const user = (content: string): UserMessage => ({ role: 'user', content, timestamp: 0 })
const text = (value: string) => ({ type: 'text' as const, text: value })
const call = (id: string) => ({ type: 'toolCall' as const, id, name: 'read_file', arguments: {} })
const assistant = (...content: AssistantMessage['content']): AssistantMessage => ({
  role: 'assistant', content, timestamp: 1, model: 'test', api: 'openai-completions', provider: 'openai',
  stopReason: content.some(part => part.type === 'toolCall') ? 'toolUse' : 'stop',
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
})
const result = (toolCallId: string, toolName = 'read_file'): ToolResultMessage => ({
  role: 'toolResult', toolCallId, toolName, timestamp: 2, content: [text('ok')], isError: false,
})

test('fork_turns counts preceding user turns, never the current one or a leading fragment', () => {
  const first = [user('first'), assistant(text('one'))]
  const second = [user('second'), assistant(call('x')), result('x'), assistant(text('two'))]
  const current = [user('current'), assistant(call('y')), result('y')]
  const messages = [assistant(text('fragment')), ...first, ...second, ...current]
  assert.deepEqual(forkContext(messages), current)
  assert.deepEqual(forkContext(messages, 1), [...second, ...current])
  assert.deepEqual(forkContext(messages, 20), [...first, ...second, ...current])
  assert.deepEqual(forkContext(messages.slice(0, 1), 20), [])
})

test('keep only adjacent one-to-one results, preserving valid siblings, text and parent history', () => {
  const prompt = user('current')
  const batch = assistant(text('checking'), call('a'), call('b'), call('pending'))
  const messages = [prompt, result('orphan'), batch, result('b'), result('a', 'wrong'), result('a'),
    result('a'), assistant(call('unanswered')), assistant(text('later')), result('unanswered')]
  const original = structuredClone(messages)
  assert.deepEqual(forkContext(messages, 0), [prompt, assistant(text('checking'), call('a'), call('b')),
    result('b'), result('a'), assistant(text('later'))])
  assert.deepEqual(messages, original)
})

test('a later user turn cannot complete a dangling call', () => {
  const messages = [user('before'), assistant(text('checking'), call('x')), user('after'), result('x')]
  assert.deepEqual(forkContext(messages, 1), [user('before'), assistant(text('checking')), user('after')])
})

test('a private report assessment only publishes an explicitly marked, nonempty final', () => {
  assert.equal(reportUpdateText('Acknowledged. Nothing changed.'), undefined)
  assert.equal(reportUpdateText('Quoted:\nALPHA_REPORT_UPDATE\nResult'), undefined)
  assert.equal(reportUpdateText('ALPHA_REPORT_UPDATE\n '), undefined)
  assert.equal(reportUpdateText('ALPHA_REPORT_UPDATE\r\nCorrection: three files.'), 'Correction: three files.')
})

test('internal mail and reports stay in their turn without starting a new one', () => {
  const report = () => markInternalMessage(user('FINAL_ANSWER'))
  const previous = [user('previous'), report()]
  const current = [user('FINAL_ANSWER'), report(), assistant(text('ok')), markInternalMessage(user('MESSAGE'))]
  const messages = [report(), ...previous, ...current]
  assert.deepEqual(forkContext(messages), current)
  assert.deepEqual(forkContext(messages, 1), [...previous, ...current])
  assert.deepEqual(forkContext([report()]), [])
})
