import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { getModel, type AssistantMessage, type ToolResultMessage } from '@earendil-works/pi-ai/compat'
import type { ManagerChat, ManagerMessage } from '../shared/manager'
import { normalModelHistory, subagentHistory } from './model-history'
import { saveAttachments } from './chat-attachments'
import { describeContext } from './context-window'
import { forkContext } from './team-context'
import { Store } from './store'

test('model history reopens complete scoped tool batches and fits the current request budget', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'alpha-native-history-'))
  const model = getModel('openai', 'gpt-4o')
  const messages: ManagerMessage[] = [
    { role: 'user', id: 'one', text: '看看文件', createdAt: '' },
    { role: 'assistant', id: 'answer', text: '已查看', createdAt: '' },
  ]
  let store = new Store(directory, [])
  t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }) })
  const open = (cwd = '/work') => normalModelHistory(store, 'chat', cwd, messages, () => 'one')
  const assistant: AssistantMessage = { role: 'assistant', provider: model.provider, model: model.id, api: model.api,
    content: [{ type: 'thinking', thinking: 'live only' }, { type: 'toolCall', id: 'call', name: 'read_file', arguments: { path: 'file' } }],
    usage: { input: 5, output: 3, totalTokens: 8, cacheRead: 0, cacheWrite: 0, cost: { input: 0, output: 0, total: 0, cacheRead: 0, cacheWrite: 0 } },
    timestamp: 1, stopReason: 'toolUse' }
  const result: ToolResultMessage = { role: 'toolResult', toolCallId: 'call', toolName: 'read_file',
    isError: false, timestamp: 2, content: [{ type: 'text', text: 'private proof SECRET' }], details: { privateLog: 'hidden' } }
  const clean = (value: string) => value.replaceAll('SECRET', '[redacted]')
  open().record('recipient', assistant, [result], clean)
  open().record('recipient', assistant, [{ ...result, toolName: 'computer_use' }], clean)
  open().record('recipient', assistant, [{ ...result, toolCallId: 'different' }], clean)
  store.close()
  store = new Store(directory, [])
  const replay = (recipient = 'recipient', cwd = '/work') => open(cwd).replay(recipient, model, { messages: [] })
  assert.deepEqual(replay().map(m => m.role), ['user', 'assistant', 'toolResult', 'assistant'])
  const archived = normalModelHistory(store, 'chat', '/work', [], () => 'two', ['one']).replay('recipient', model, { messages: [] })
  assert.match(JSON.stringify(archived), /早期轮次/)
  assert.deepEqual(forkContext(archived), [])
  const snapshot = describeContext({ messages: replay() }, model.id, model.contextWindow, '', '', { redact: clean })
  assert.ok(snapshot.items.some(item => item.kind === 'files' && item.name === 'read_file'))
  const raw = JSON.stringify(replay())
  assert.match(raw, /private proof \[redacted\]/)
  assert.doesNotMatch(raw, /privateLog|SECRET|live only/)
  assert.deepEqual(replay('other').map(m => m.role), ['user', 'assistant'])
  assert.deepEqual(replay('recipient', '/other').map(m => m.role), ['user', 'assistant'])

  const small = { ...model, contextWindow: 8192, maxTokens: 2048 }
  const followUp = normalModelHistory(store, 'numbers', '/work', [
    { role: 'user', id: 'u', text: '请记住编号 417', createdAt: '' },
    { role: 'assistant', id: 'a', text: '记下了', createdAt: '' },
  ], () => 'q').replay('recipient', small, {
    systemPrompt: 'Read this file. '.repeat(375),
    messages: [{ role: 'user', content: '编号是多少？', timestamp: 3 }],
  })
  assert.equal(followUp.length, 2)
  assert.match(JSON.stringify(followUp), /编号 417/)
  const request = { messages: [{ role: 'user' as const, content: 'x'.repeat(6000), timestamp: 3 }] }
  assert.match(JSON.stringify(open().replay('recipient', small, request)), /private proof/)
  open().record('recipient', assistant, [{ ...result, content: [{ type: 'text', text: 'latest proof ' + 'X'.repeat(20000) }] }], clean)
  assert.match(JSON.stringify(open().replay('recipient', small, { messages: [] })), /latest proof/)
  const withNotice = open().replay('recipient', small, request)
  assert.deepEqual(forkContext(withNotice), withNotice, 'omission notice belongs to the preceding user turn')
  const truncated = JSON.stringify(withNotice)
  assert.doesNotMatch(truncated, /private proof/, 'older results must not substitute for a newer result that exceeds the budget')
  assert.match(truncated, /已省略.*重新查证/)
  assert.doesNotMatch(JSON.stringify(open().replay('other', small, request)), /已省略/)
  open().record('recipient', assistant, [{ ...result, content: [{ type: 'text', text: 'newest proof' }] }], clean)
  const suffix = JSON.stringify(open().replay('recipient', small, request))
  assert.match(suffix, /newest proof/)
  assert.doesNotMatch(suffix, /private proof|latest proof/)
  assert.match(suffix, /已省略/)
  const mixedRequest = { messages: [{ role: 'user' as const, content: '英文A'.repeat(4000), timestamp: 4 }] }
  assert.doesNotMatch(JSON.stringify(open().replay('recipient', small, mixedRequest)), /newest proof/)
  open().record('recipient', assistant, [{ ...result, content: [{ type: 'text', text: '中文A'.repeat(4000) }] }], clean)
  // This row's legacy UTF-16 cost fits the empty request; its UTF-8 cost exceeds 6,144 estimated input tokens.
  const multilingual = JSON.stringify(open().replay('recipient', small, { messages: [] }))
  assert.doesNotMatch(multilingual, /中文A|newest proof/)
  assert.match(multilingual, /已省略/)
  // Public answers nearly fill the window. A scoped omitted tool batch must still be signalled.
  const empty = { messages: [] }
  const windowFor = (budget: number) => ({ ...model, contextWindow: 2048 + Math.ceil((budget + JSON.stringify(empty).length) / 4), maxTokens: 2048 })
  const publicBytes = messages.reduce((sum, item) => sum + Buffer.byteLength(item.text) + 96, 0)
  const tight = JSON.stringify(open().replay('recipient', windowFor(publicBytes), empty))
  assert.match(tight, /已省略.*重新查证/)
  assert.doesNotMatch(tight, /已查看/)
  assert.deepEqual(open().replay('recipient', windowFor(150), empty), [])
  // The other recipient has no stored evidence to omit; keep its ordinary history at the same boundary.
  assert.deepEqual(open().replay('other', windowFor(publicBytes), empty).map(m => m.role), ['user', 'assistant'])
  store.forgetModelSteps('chat', ['one'])
  assert.deepEqual(replay().map(m => m.role), ['user', 'assistant'])
})


test('scoped report replay also recovers legacy reports with a matching native spawn receipt', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'alpha-report-history-'))
  const store = new Store(directory, [])
  t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }) })
  const model = getModel('openai', 'gpt-4o')
  const chat: ManagerChat = { id: 'chat', title: '', status: 'ready', updatedAt: '',
    messages: [{ role: 'assistant', id: 'owner', text: 'Summary', createdAt: '', subagents: [] }] }
  const report = { task: 'count', status: 'succeeded' as const, startedAt: '2026-01-01', parentToolCallId: 'scope:1' }
  const scope = subagentHistory(store, chat, '/repo').scope('recipient')
  chat.messages[0].subagents!.push(
    { ...report, subagentId: 'new', output: 'new proof', historyScope: scope },
    { ...report, subagentId: 'old', output: 'old proof' },
    { ...report, subagentId: 'child', agentAddress: '/小A/review', output: 'checked conclusion', historyScope: scope },
    { ...report, subagentId: 'grandchild', agentAddress: '/小A/review/check', output: 'unverified hypothesis', historyScope: scope },
    { ...report, subagentId: 'other', agentAddress: '/other/review', output: 'another root', historyScope: scope },
    { ...report, subagentId: 'unbound', output: 'unbound proof' },
  )
  const receipt = JSON.stringify([{ role: 'toolResult', toolName: 'spawn', isError: false, content: [{ type: 'text', text: '已在后台启动 subagent：old' }] }])
  store.saveModelStep('chat', 'user', '/repo', 'recipient', receipt.length, receipt)
  const history = subagentHistory(store, chat, '/repo')
  const reports = history.replay('recipient', model, { messages: [] })
  assert.deepEqual(forkContext(reports.map(report => report.message)), [])
  const notice = history.replay('recipient', { ...model, contextWindow: 567, maxTokens: 512 }, { messages: [] })
  assert.match(JSON.stringify(notice), /已省略/)
  assert.deepEqual(forkContext(notice.map(report => report.message)), [])
  const raw = JSON.stringify(reports)
  assert.match(raw, /checked conclusion/)
  assert.doesNotMatch(raw, /unverified hypothesis|another root/)
  assert.match(raw, /old proof/)
  assert.match(raw, /new proof/)
  assert.doesNotMatch(raw, /unbound proof/)
  assert.deepEqual(history.replay('another-account', model, { messages: [] }), [])
  assert.deepEqual(subagentHistory(store, chat, '/different').replay('recipient', model, { messages: [] }), [])
  assert.deepEqual(history.replay('recipient', { ...model, contextWindow: 513, maxTokens: 512 }, { messages: [] }), [])
})

test('fork lookback includes reports only from the owning turns, regardless of completion order', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'alpha-fork-reports-'))
  const store = new Store(directory, [])
  t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }) })
  const model = getModel('openai', 'gpt-4o')
  const chat: ManagerChat = { id: 'chat', title: '', status: 'ready', updatedAt: '', messages: [] }
  const scope = subagentHistory(store, chat, '/repo').scope('recipient')
  for (const [index, turn] of ['archived', 'older', 'latest'].entries()) {
    chat.messages.push({ role: 'user', id: turn, text: turn, createdAt: '' },
      { role: 'assistant', id: `reply-${turn}`, text: '', createdAt: '', subagents: [{ subagentId: turn,
        parentToolCallId: turn, task: 'work', output: `proof-${turn}`, status: 'succeeded', historyScope: scope,
        startedAt: '2026-01-01', finishedAt: `2026-01-0${4 - index}` }] })
  }
  const current = { messages: [{ role: 'user' as const, content: 'current', timestamp: 0 }] }
  const reports = subagentHistory(store, chat, '/repo').replay('recipient', model, current)
  const previous = normalModelHistory(store, chat.id, '/repo', chat.messages.slice(2), () => 'current', ['archived'])
    .replay('recipient', model, current, reports)
  assert.match(JSON.stringify(previous), /proof-archived/)
  const wire = [...previous, ...current.messages]
  assert.deepEqual(forkContext(wire), current.messages)
  assert.match(JSON.stringify(forkContext(wire, 1)), /proof-latest/)
  assert.doesNotMatch(JSON.stringify(forkContext(wire, 1)), /proof-older|proof-archived/)
  assert.match(JSON.stringify(forkContext(wire, 2)), /proof-older/)
  assert.doesNotMatch(JSON.stringify(forkContext(wire, 2)), /proof-archived/)
})

test('native final answers preserve signatures only for the same visible reply and recipient', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'alpha-final-'))
  const store = new Store(directory, [])
  t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }) })
  const model = getModel('openai', 'gpt-4o')
  const messages: ManagerMessage[] = [{ role: 'assistant', id: 'reply', text: 'done', createdAt: '' }]
  const history = normalModelHistory(store, 'chat', '/repo', messages, () => 'user', [], { replyId: () => 'reply' })
  const answer: AssistantMessage = { role: 'assistant', api: model.api, model: model.id, provider: model.provider,
    content: [{ type: 'text', text: 'done', textSignature: '{"v":1,"id":"msg_original","phase":"final_answer"}' }],
    usage: { input: 1, output: 1, totalTokens: 2, cacheRead: 0, cacheWrite: 0, cost: { input: 0, output: 0, total: 0, cacheRead: 0, cacheWrite: 0 } },
    stopReason: 'stop', timestamp: 1 }
  const read = (recipient = 'recipient') => history.replay(recipient, model, { messages: [] })
  history.record('recipient', answer, [], value => value.replace('original', 'hidden'))
  assert.doesNotMatch(JSON.stringify(read()), /textSignature/)
  messages[0].text = 'redacted'
  history.record('recipient', answer, [], value => value.replace('done', 'redacted'))
  assert.doesNotMatch(JSON.stringify(read()), /textSignature/, 'a redacted final must not retain its original signature')
  messages[0].text = 'done'
  history.record('recipient', answer, [], value => value)
  assert.deepEqual(read(), [answer])
  messages[0].text = '中文'.repeat(1000)
  const chinese = { ...answer, content: [{ ...answer.content[0], type: 'text' as const, text: messages[0].text }] }
  history.record('zh', chinese, [], value => value)
  const small = { ...model, contextWindow: 4096, maxTokens: 2048 }
  assert.ok(JSON.stringify(history.replay('zh', small, { messages: [] })).includes('msg_original'), 'charge UTF-8 text only once')
  messages[0].text = 'done'
  assert.doesNotMatch(JSON.stringify(read('other')), /textSignature/)
  messages[0].text = 'updated'
  assert.doesNotMatch(JSON.stringify(read()), /textSignature|done/)
  store.forgetModelSteps('chat', ['reply'])
  messages[0].text = 'done'
  assert.doesNotMatch(JSON.stringify(read()), /textSignature/)
})

test('tool history leaves room for appends after overflow and keeps the same complete prefix', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'alpha-window-'))
  const store = new Store(directory, [])
  t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }) })
  const append = (timestamp: number) => store.saveModelStep('chat', 'user', '/repo', 'model', 5000, JSON.stringify([{ timestamp }]))
  const read = (budget = 40000) => store.modelSteps('chat', ['user'], '/repo', 'model', budget)
    .steps.get('user')?.map(batch => batch[0].timestamp)
  for (let i = 1; i <= 9; i++) append(i)
  assert.deepEqual(read(), [4, 5, 6, 7, 8, 9])
  assert.deepEqual(read(31000), [4, 5, 6, 7, 8, 9])
  append(10)
  assert.deepEqual(read(39800), [4, 5, 6, 7, 8, 9, 10])
  assert.deepEqual(read(65000), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
  assert.deepEqual(read(50000), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 'discard an obsolete cut after the budget grows')
  store.forgetModelSteps('chat', ['user'])
  for (let i = 1; i <= 9; i++) append(i)
  assert.deepEqual(read(34000), [5, 6, 7, 8, 9])
  assert.deepEqual(read(31000), [5, 6, 7, 8, 9], 'a tighter budget must not restore trimmed batches')
})

test('re-uploading the same file does not restore attachments across workspace or turn boundaries', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'alpha-attachment-window-'))
  const store = new Store(directory, [])
  t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }) })
  const attachments = saveAttachments([{ name: 'file.txt', type: 'text/plain', data: 'YWJj' }], store, [])!
  const user = (id: string, workspacePath = '/repo'): ManagerMessage => ({ id, role: 'user', workspacePath, text: id, createdAt: '' })
  const read = (messages: ManagerMessage[]) => normalModelHistory(store, 'chat', '/repo', messages, () => 'now', [], {
    replyId: () => 'reply', attachments, workspacePath: '/repo',
  }).replay('model', getModel('openai', 'gpt-4o'), { messages: [] }).map(m => Array.isArray(m.content))
  const upload = { ...user('first'), attachments }
  assert.deepEqual(read([upload, user('other', '/other'), { ...user('last'), attachments }]), [false, false, true])
  assert.deepEqual(read([upload, ...Array.from({ length: 5 }, (_, i) => user(String(i)))]), Array(6).fill(false))
})
