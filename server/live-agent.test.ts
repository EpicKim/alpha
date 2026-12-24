import { Type } from 'typebox'
import assert from 'node:assert/strict'
import test from 'node:test'
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai/compat'
import { Agent, type AgentMessage } from '@earendil-works/pi-agent-core'
import { Inbox, notificationTools, registerChild } from './live-agent'

test('steering arriving after the final SDK queue poll continues on the same instance exactly once', async () => {
  const inbox = new Inbox()
  const queued: AgentMessage[] = []
  const seen: AgentMessage[] = []
  let prompts = 0
  let continues = 0
  const agent = {
    state: {}, subscribe: () => () => {},
    steer: (message: AgentMessage) => queued.push(message),
    hasQueuedMessages: () => queued.length > 0,
    prompt: async () => {
      prompts++
      seen.push(...queued.splice(0))
      queueMicrotask(() => inbox.send('late'))
    },
    continue: async () => { continues++; seen.push(...queued.splice(0)) },
  }
  inbox.send('first')
  inbox.send('second')
  await inbox.prompt(agent as unknown as Agent, 'original', new AbortController().signal)
  assert.deepEqual(seen.map(message => message.content), ['first', 'second', 'late'])
  assert.equal(prompts, 1)
  assert.equal(continues, 1)
  inbox.send('after detach')
  assert.deepEqual(inbox.takeWaiting().map(message => message.content), ['after detach'])
})

test('a pending delivery reports closure and cannot be redirected to another invocation', async t => {
  const controller = new AbortController()
  t.after(() => controller.abort())
  const first = registerChild('current', 'same-task', '校对', controller.signal)
  registerChild('other-run', 'same-task', '其他运行', controller.signal)
  const [tool] = notificationTools(['current'])
  assert.ok(!tool.description.includes('其他运行'))
  const [{ agent_id }] = JSON.parse(tool.description.split('可选目标 ')[1])
  const args = { agent_id, message: '补充要求' }
  const pending = tool.execute('call', args)
  first.close()
  const replacement = registerChild('current', 'same-task', '校对', controller.signal)
  await assert.rejects(pending, /接收指令前已结束/)
  await assert.rejects(tool.execute('late-call', args), /未投递/)
  assert.deepEqual(replacement.inbox.takeWaiting(), [])
})

test('ordinary requests and retained history place mail once, after the complete tool batch', async () => {
  const inbox = new Inbox(), requests: string[][] = []
  const labels = (messages: AgentMessage[]) => messages.filter(m => m.role !== 'system').map(m => m.role === 'user' ? String(m.content) : m.role)
  const agent = new Agent({
    steeringMode: 'all',
    initialState: { tools: [{ name: 'probe', label: 'probe', description: 'probe', parameters: Type.Object({}),
      execute: async id => {
        if (id === 'a') {
          assert.ok(inbox.postTeamMessage('during tools', 'alice'))
          inbox.send('second update')
        }
        return { content: [{ type: 'text', text: id }], details: {} }
      } }] },
    transformContext: async messages => inbox.deliverTeamMail(messages),
    streamFn: (model, context) => {
      requests.push(labels(context.messages))
      const calls = requests.length === 1 ? ['a', 'b'] : requests.length === 2 ? ['c'] : []
      if (requests.length === 1) {
        assert.ok(inbox.postTeamMessage('during request', 'alice'))
        inbox.send('updated instruction')
      }
      const reason = calls.length ? 'toolUse' : 'stop'
      const stream = createAssistantMessageEventStream()
      stream.push({ type: 'done', reason, message: { role: 'assistant', api: model.api, provider: model.provider, model: model.id,
        timestamp: Date.now(), stopReason: reason, content: calls.length ? calls.map(id => ({ type: 'toolCall', id, name: 'probe', arguments: {} })) : [{ type: 'text', text: 'ok' }],
        usage: { input: 0, output: 0, totalTokens: 0, cacheRead: 0, cacheWrite: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } } })
      return stream
    },
  })
  const signal = new AbortController().signal
  await inbox.runTeamTurn(signal, async () => {
    assert.ok(inbox.postTeamMessage('starting', 'alice'))
    await inbox.prompt(agent, 'task', signal)
  })
  const first = ['task', 'starting']
  const second = [...first, 'assistant', 'toolResult', 'toolResult', 'during request', 'updated instruction', 'during tools', 'second update']
  const third = [...second, 'assistant', 'toolResult']
  assert.deepEqual(requests, [first, second, third])
  assert.deepEqual(labels(agent.state.messages), [...third, 'assistant'])
  await inbox.prompt(agent, 'next', signal)
  assert.deepEqual(requests[3], [...third, 'assistant', 'next'])
})

test('child finals enter the parent mailbox immediately; unread idle finals wake the parent before the last sibling finishes', async () => {
  const inbox = new Inbox(), signal = new AbortController().signal
  let resolve!: (text: string) => void
  const promise = new Promise<string>(r => { resolve = r })
  const state = { messages: [] as AgentMessage[] }, queued: AgentMessage[] = []
  const requests: unknown[][] = []
  const read = () => requests.push(inbox.deliverTeamMail([...state.messages]).map(m => m.content))
  const agent = {
    state, subscribe: () => () => {}, hasQueuedMessages: () => !!queued.length,
    followUp: (m: AgentMessage) => queued.push(m),
    prompt: async () => {
      inbox.trackReport(promise, signal, 'owner')
      inbox.trackReport(Promise.resolve('first'), signal, 'owner')
      await Promise.resolve()
      read() // The parent can use first without waiting for either sibling.
      inbox.trackReport(Promise.resolve('second'), signal, 'owner')
      // Third stays blocked until second has been reviewed.
    },
    continue: async () => {
      state.messages.push(...queued.splice(0)); read()
      if (requests.length === 2) resolve('third')
    },
  }
  await inbox.prompt(agent as unknown as Agent, 'task', signal)
  assert.deepEqual(requests, [['first'], ['first', 'second'], ['first', 'second', 'third']])
})
