import { strict as assert } from 'node:assert'
import test from 'node:test'
import { Type } from '@mariozechner/pi-ai'
import type { Agent, AgentTool } from '@mariozechner/pi-agent-core'
import { Inbox } from './live-agent'
import { teamTools } from './team-tools'
import type { SubagentRun } from '../shared/types'

const call = (tools: AgentTool[], name: string, args: object) => tools.find(t => t.name === name)!.execute('call', args)
test('named teammates receive mail without starting another turn; nested dispatch retains addresses', async () => {
  const inbox = new Inbox(), signal = new AbortController().signal
  const childTools = new Map<string, AgentTool[]>(), starts: SubagentRun[] = [], tasks: string[] = []
  let ready!: () => void
  const startup = new Promise<void>(r => { ready = r })
  let release!: () => void, recipient = 'alice'
  const gate = new Promise<void>(r => { release = r })
  const tools = teamTools({ id: '/alpha', inbox, history: () => [], recipient: () => recipient }, 'run', signal, () => record => {
    starts.push(record); return () => {}
  }, () => (id, _, mail, tools) => {
    childTools.set(id, tools)
    return { history: () => [], turn: async task => {
      tasks.push(task)
      if (task === 'first') {
        await startup
        const fake = { state: { messages: [] }, followUp: () => {}, subscribe: () => () => {}, hasQueuedMessages: () => false, prompt: () => gate }
        await mail.prompt(fake as unknown as Agent, task, signal)
        assert.match(JSON.stringify(fake.state.messages), /check filenames/)
      }
      return task
    } }
  }, s => s)
  assert.deepEqual(tools.map(tool => tool.name), ['spawn', 'send_message'])
  const id = (await call(tools, 'spawn', { name: 'review', task: 'first' })).details.agent_id
  assert.equal(id, '/alpha/review')
  assert.equal((await call(tools, 'spawn', { name: 'review', task: 'second' })).details.agent_id, '/alpha/review-2')
  assert.equal((await call(childTools.get(id)!, 'spawn', { name: 'check', task: 'nested' })).details.agent_id, '/alpha/review/check')
  await call(tools, 'send_message', { agent_id: id, message: 'check filenames' })
  recipient = 'bob'
  await assert.rejects(call(tools, 'send_message', { agent_id: id, message: 'forbidden' }), /Unknown agent_id/)
  ready()
  release(); await inbox.settleReports()
  recipient = 'alice'
  await assert.rejects(call(tools, 'send_message', { agent_id: id, message: 'too late' }), /not running/)
  assert.deepEqual(tasks, ['first', 'second', 'nested'])
  assert.ok(starts.every(run => run.status === 'succeeded'))
  assert.deepEqual(starts.map(run => run.agentAddress), ['/alpha/review', '/alpha/review-2', '/alpha/review/check'])
})

test('root and child register one scoped mailbox and honor the same messaging switch', async () => {
  const signal = new AbortController().signal, calls: unknown[] = []
  const schema = Type.Object({ agent_id: Type.Optional(Type.String()), message: Type.Optional(Type.String()) })
  const workflowMailbox: AgentTool<typeof schema> = { name: 'send_message', label: 'workflow', parameters: schema,
    description: 'scoped workflow targets', async execute(_, args) {
      calls.push(args); return { content: [{ type: 'text', text: 'workflow' }], details: {} }
    } }
  const childTools = new Map<string, AgentTool[]>()
  const build = (messaging: boolean) => teamTools({ id: '/root', inbox: new Inbox(), recipient: () => 'model', history: () => [] },
    'scope', signal, () => () => () => {}, () => (id, _, _mail, tools) => {
      childTools.set(id, tools)
      return { history: () => [], turn: async () => 'done' }
    }, s => s, { workflowMailbox, messaging })
  for (const enabled of [true, false]) {
    const root = build(enabled)
    await call(root, 'spawn', { name: 'child', task: 'go' })
    for (const tools of [root, childTools.get('/root/child')!]) {
      const send = tools.filter(t => t.name === 'send_message')
      assert.equal(send.length, Number(enabled))
      if (!enabled) continue
      assert.equal(send[0].parameters, schema)
      await send[0].execute('discover', {})
      await send[0].execute('workflow', { agent_id: '["run","node"]', message: 'hi' })
      await assert.rejects(send[0].execute('unknown', { agent_id: '/elsewhere', message: 'hi' }), /Unknown agent_id/)
      await assert.rejects(send[0].execute('incomplete', { agent_id: '/elsewhere' }), /provide a message/)
    }
  }
  assert.deepEqual(calls, [{}, { agent_id: '["run","node"]', message: 'hi' }, {}, { agent_id: '["run","node"]', message: 'hi' }])
})
