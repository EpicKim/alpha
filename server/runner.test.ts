import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { basename, dirname, join, resolve } from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { WorkflowSubagentTranscript } from '../src/AgentTranscript'
import test, { type TestContext } from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import type { A2AMessage } from '../shared/a2a'
import type { Edge, Run, WorkflowSubagent, Workflow } from '../shared/types'
import { authorizeTerminal, decideFileAccess, terminalChat } from './file-access'
import { executeAgent } from './agents'
import { Manager } from './manager'
import { InputRequired } from './clarification'
import { Runner as ProductionRunner } from './runner'
import { TestRunner as Runner } from './runner-fixture'
import { spawnSubagent } from './subagents'
import { streamRun } from './run-events'
import { Store } from './store'
import { parseWorkflow } from './workflow'
import { workflowContext, workflowMaterialTool, workflowTextBudget } from './workflow-context'

const node = (id: string): WorkflowSubagent => ({
  id,
  agentAlias: id,
  prompt: id,
  agent: 'pi',
  icon: 'brief',
  position: { x: 0, y: 0 },
})
const edge = (
  source: string,
  target: string,
  condition: Edge['condition'],
  value?: string,
): Edge => ({ id: source + '-' + target, source, target, condition, value })
const flow = (...ids: string[]): Workflow => ({
  id: 'test',
  name: 'Test',
  description: '',
  updatedAt: '',
  subagents: ids.map(node),
  edges: [],
})

function fixture(context: TestContext) {
  const root = resolve(tmpdir())
  const directory = mkdtempSync(join(root, 'alpha-test-'))
  const store = new Store(directory, [])
  context.after(() => {
    store.close()
    if (dirname(directory) === root && basename(directory).startsWith('alpha-test-')) {
      rmSync(directory, { recursive: true, force: true })
    }
  })
  return store
}

async function completed(store: Store, id: string): Promise<Run> {
  for (let attempt = 0; attempt < 100; attempt++) {
    const run = store.run(id)
    if (run.finishedAt) return run
    await wait(10)
  }
  throw new Error('Timed out waiting for run')
}

async function pendingQuestion(store: Store, id: string, subagentId: string) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const node = store.run(id).subagents.find(node => node.subagentId === subagentId)
    const question = node?.questions?.find(item => item.answer === undefined)
    if (node?.status === 'waiting' && question) return question
    await wait(10)
  }
  throw new Error('Timed out waiting for question')
}

test('workflow terminal approval reaches the run snapshot and resumes only its node', async t => {
  const store = fixture(t)
  store.setPermissionMode('ask')
  const runner = new Runner(store, async ({ cwd, signal }) => {
    await authorizeTerminal(cwd, 'pwd', signal)
    return terminalChat()
  })
  const { id } = runner.start(flow('review'), '')
  for (let attempt = 0; attempt < 100 && !runner.snapshot(id).fileAccess; attempt++) await wait(10)
  const question = runner.snapshot(id).fileAccess
  assert.equal(question?.operation, 'run_terminal')
  assert.equal(question.requestId, 'review')
  assert.equal(store.run(id).fileAccess, undefined)
  assert.throws(() => decideFileAccess('another-run', { ...question, choice: 'once' }))
  decideFileAccess('run:' + id, { ...question, choice: 'once' })
  assert.equal((await completed(store, id)).subagents[0].output, 'run:' + id)
  assert.equal(runner.snapshot(id).fileAccess, undefined)
})

test('finished nodes and helpers drop summaries while a sibling is still running', async t => {
  const store = fixture(t)
  let finish!: () => void
  const gate = new Promise<void>(resolve => { finish = resolve })
  const runner = new Runner(store, async ({ prompt, signal, onActivity, onSubagent }) => {
    onActivity!('分析', prompt + '摘要')
    if (prompt === 'second') {
      let report!: Promise<string>
      const tool = spawnSubagent('scope', signal, onSubagent!, async (_task, _signal, activity) => {
        activity('分析', '助手摘要')
        return 'done'
      }, value => value, result => { report = result })
      await tool.execute('call', { task: 'check' })
      await report
      await gate
    }
    return 'done'
  })
  const { id } = runner.start(flow('first', 'second'), '')
  for (let i = 0; i < 100 && runner.snapshot(id).subagents[0].status !== 'succeeded'; i++) await wait(10)
  const snapshot = runner.snapshot(id)
  finish()
  await completed(store, id)
  assert.equal(snapshot.subagents[0].status, 'succeeded')
  assert.equal(snapshot.subagents[1].subagents?.[0].status, 'succeeded')
  assert.match(JSON.stringify(snapshot), /second摘要/)
  assert.doesNotMatch(JSON.stringify(snapshot), /first摘要|助手摘要/)
})

test('activity is visible while different agents run in parallel, bounded per node, and frozen after cancellation', async (t) => {
  const store = fixture(t)
  let started!: () => void
  let finish!: () => void
  const running = new Promise<void>(resolve => { started = resolve })
  const release = new Promise<void>(resolve => { finish = resolve })
  const runner = new Runner(store, async ({ prompt, onActivity }) => {
    assert.ok(onActivity)
    for (let step = 1; step <= 61; step++) onActivity(prompt + ' ' + step)
    onActivity(prompt + ' 61')
    onActivity(prompt + ' 61', '临时摘要')
    if (prompt === 'second') started()
    await release
    onActivity('late')
    return 'done'
  })
  const workflow = flow('first', 'second')
  const { id } = runner.start(workflow, '')
  await running
  const { subagents } = store.run(id)
  assert.ok(runner.snapshot(id).subagents.every(node => node.activities?.at(-1)?.summary === '临时摘要'))
  assert.doesNotMatch(JSON.stringify(subagents), /临时摘要/)
  for (const node of subagents) {
    assert.equal(node.status, 'running')
    assert.equal(node.activities?.length, 60)
    assert.equal(node.activities[0].message, node.agentAlias + ' 2')
    assert.equal(node.activities.at(-1)?.message, node.agentAlias + ' 61')
    assert.ok(node.activities.every(event => Number.isFinite(Date.parse(event.at))))
  }
  runner.cancel(id)
  finish()
  await wait(0)
  assert.deepEqual(store.run(id).subagents.map(node => node.activities), subagents.map(node => node.activities))
})

test('helper snapshots keep launch order and ownership through failure, pause, and a new attempt', async t => {
  const store = fixture(t)
  let started!: () => void, fastDone!: () => void
  const both = new Promise<void>(resolve => { started = resolve })
  const fast = new Promise<void>(resolve => { fastDone = resolve })
  let calls = 0
  const runner = new Runner(store, async ({ onSubagent, signal, prompt, handoff }) => {
    const reports: Promise<string>[] = []
    const tool = spawnSubagent(handoff!.messageId, signal, onSubagent!, async (node, child, activity, text) => {
      if (++calls === 4) started()
      if (node.endsWith('slow') && calls <= 4) {
        await new Promise<void>(resolve => child.addEventListener('abort', () => resolve(), { once: true }))
        child.throwIfAborted()
      }
      activity(node + ' reporting')
      text(node + ' progress')
      if (node === 'b fast') throw new Error('b error')
      return node + ' result'
    }, value => value, result => { reports.push(result) })
    const slow = tool.execute('1', { task: prompt + ' slow' })
    const quick = tool.execute('2', { task: prompt + ' fast' })
    if (prompt === 'b') void reports[1].then(fastDone)
    await Promise.all([slow, quick, ...reports])
    return 'done'
  })
  const { id } = runner.start(flow('a', 'b'), '')
  await Promise.all([both, fast])
  let { subagents } = store.run(id)
  for (const [i, node] of subagents.entries()) {
    const [slow, quick] = node.subagents!
    assert.deepEqual([slow.task, quick.task], [node.agentAlias + ' slow', node.agentAlias + ' fast'])
    assert.equal(slow.liveText, undefined)
    assert.equal(slow.status, 'running')
    assert.equal(quick.liveText, quick.task + ' progress')
    assert.equal(quick.status, i ? 'failed' : 'succeeded')
    assert.equal(quick.error ?? quick.output, i ? 'b error' : 'a fast result')
    assert.equal(node.activities, undefined)
  }
  runner.pause(id)
  const paused = store.run(id)
  for (const node of paused.subagents) assert.equal(node.subagents![0].status, 'cancelled')
  runner.resume(id)
  subagents = (await completed(store, id)).subagents
  for (const [i, node] of subagents.entries()) {
    const records = node.subagents!
    assert.deepEqual(records.slice(0, 2), paused.subagents[i].subagents)
    assert.deepEqual(records.map(item => item.attempt), [1, 1, 2, 2])
    assert.equal(new Set(records.map(item => item.executionId)).size, 2)
    assert.equal(new Set(records.map(item => item.subagentId)).size, 4)
  }
})

test('a real event stream delivers partial text before node completion and resumes from a snapshot', async t => {
  const store = fixture(t)
  let finish!: () => void
  let notify!: () => void
  const release = new Promise<void>(resolve => { finish = resolve })
  const started = new Promise<void>(resolve => { notify = resolve })
  let append!: (delta: string) => void
  const runner = new Runner(store, async ({ onText }) => {
    append = onText!
    notify()
    await release
    return '完整交付'
  })
  const { id } = runner.start(flow('spec'), '')
  const server = createServer((_req, res) => streamRun(res, runner, id))
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { finish(); server.closeAllConnections(); server.close() })
  const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port
  await started
  const response = await fetch(url, { signal: AbortSignal.timeout(5000) })
  assert.match(response.headers.get('content-type')!, /text\/event-stream/)
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader()
  const nextRun = async () => JSON.parse((await reader.read()).value!.trim().slice(6)) as Run
  assert.equal((await nextRun()).subagents[0].status, 'running')
  append('第一段')
  assert.equal((await nextRun()).subagents[0].liveText, '第一段')
  append('，第二段')
  assert.equal((await nextRun()).subagents[0].liveText, '第一段，第二段')
  assert.equal(runner.snapshots()[0].subagents[0].status, 'running')
  finish()
  assert.equal((await nextRun()).subagents[0].output, '完整交付')
  assert.equal((await reader.read()).done, true)
  const reconnect = await (await fetch(url)).text()
  assert.equal(JSON.parse(reconnect.trim().slice(6)).subagents[0].liveText, '第一段，第二段')
})

test('each role keeps its activity and actual handoff order in the run snapshot', async t => {
  const store = fixture(t)
  const workflow = flow('qa', 'spec', 'build')
  const roles = ['测试', '产品经理', '研发']
  workflow.subagents.forEach((node, i) => { node.agentAlias = roles[i] })
  workflow.edges = [edge('spec', 'build', 'success'), edge('build', 'qa', 'success')]
  const runner = new Runner(store, async ({ handoff, onActivity }) => {
    const owner = handoff!.metadata!.agentAlias!
    onActivity!(owner + '调用工具')
    return owner + '已交付'
  })
  const { id } = runner.start(workflow, '')
  await completed(store, id)
  const subagents = store.run(id).subagents
  assert.deepEqual(subagents.map(node => node.agentAlias), roles)
  assert.deepEqual(subagents.map(node => node.startOrder), [3, 1, 2])
  assert.deepEqual(subagents.map(node => node.activities?.map(entry => entry.message)), roles.map(role => [role + '调用工具']))
})

type FixtureRequest = {
  tools: { function: { name: string } }[]
  messages: { role: string; content: string }[]
}
async function piFixture(t: TestContext, store: Store, respond: (wire: FixtureRequest) => { text: string; call?: never } | { call: { name: string; args: unknown }; text?: never }) {
  const original = process.env.ALPHA_DATA_DIR
  process.env.ALPHA_DATA_DIR = store.directory
  t.after(() => {
    if (original === undefined) delete process.env.ALPHA_DATA_DIR
    else process.env.ALPHA_DATA_DIR = original
  })
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    const { text, call } = respond(JSON.parse(body))
    const delta = call ? { tool_calls: [{ index: 0, id: 'call', type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) } }] } : { content: text }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.end('data: ' + JSON.stringify({ id: 'test', object: 'chat.completion.chunk', model: 'fixture', choices: [
      { index: 0, delta: { role: 'assistant', ...delta }, finish_reason: call ? 'tool_calls' : 'stop' },
    ] }) + '\n\ndata: [DONE]\n\n')
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.closeAllConnections(); server.close() })
  writeFileSync(join(store.directory, 'pi.json'), JSON.stringify({ version: 2, defaultSource: 'codex', configs: [{ version: 1, source: 'codex', key: 'fixture-key', thinkingLevel: 'off', importedModels: [],
    model: { api: 'openai-completions', provider: 'openai', id: 'fixture', name: 'fixture', baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
      headers: {}, reasoning: false, input: ['text'], contextWindow: 128000, maxTokens: 4096, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
  }] }))
}

test('a single chapter requested in chat rejects new work at final review', async t => {
  const store = fixture(t)
  const roles = ['编导', '画师', '验收']
  const workflow = flow(...roles)
  workflow.edges = [edge('编导', '画师', 'success'), edge('画师', '验收', 'success')]
  const saved = store.create(workflow)
  const calls: string[] = []
  const reports = [
    { outcome: 'continue', report: '再做试玩', extendedWorkItems: ['第10章', '玩家界面试玩'] },
    { outcome: 'complete', report: '本章完成，准备追加试玩', extendedWorkItems: ['玩家界面试玩'] },
    { outcome: 'complete', report: '第10章结构化验收通过。' },
  ]
  await piFixture(t, store, ({ tools, messages }) => {
    const name = tools[0].function.name
    if (name === 'dispatch_workflow_agents') {
      const context = messages.find(message => message.role === 'user')!.content
      const { ready } = JSON.parse(context.split('\n\n')[0]) as { ready: string[] }
      return { call: { name, args: { assignments: ready.map(id => ({ id })), ...(ready.includes('编导') && { orderedWorkItems: [] }) } } }
    }
    assert.equal(name, 'submit_workflow_report')
    assert.ok(reports.length)
    return { call: { name, args: reports.shift() } }
  })
  const runner = new ProductionRunner(store, async ({ handoff }) => {
    const role = handoff!.metadata!.agentAlias!
    calls.push(role)
    return role === '验收' ? '第10章结构化验收通过，未做玩家界面试玩。' : `${role}已交付`
  })
  const manager = new Manager(store, runner, async request => ({ kind: 'reuse', workflow: saved,
    input: request.messages.at(-1)!.text, text: '启动第10章制作' }), async () => ({ agents: [], sources: [], selectedSource: null }))
  t.after(() => manager.shutdown())
  manager.send('chapter', 'start', '完成第10章制作', '', saved.id)
  for (let i = 0; i < 100 && !store.runs().length; i++) await wait(10)
  const result = await completed(store, manager.get('chapter').messages[1].runId!)
  assert.equal(result.report, '第10章结构化验收通过。')
  assert.equal(result.status, 'succeeded')
  assert.deepEqual(calls, roles)
  assert.deepEqual(result.orderedWorkItems, [])
  assert.equal(store.runs().length, 1)
})

test('Pi asks in text and resumes a persisted question after reopening', async t => {
  const store = fixture(t)
  const requests: string[] = []
  const managerCalls: string[] = []
  await piFixture(t, store, wire => {
    const names = wire.tools.map((tool: { function: { name: string } }) => tool.function.name)
    const managerTool = names.find((name: string) => ['dispatch_workflow_agents', 'submit_workflow_report'].includes(name))
    if (managerTool) {
      const expectedTools = managerTool === 'submit_workflow_report' ? [managerTool, 'read_workflow_material'] : [managerTool]
      assert.deepEqual(names, expectedTools)
      managerCalls.push(managerTool)
    } else requests.push(JSON.stringify(wire))
    const lookup = managerTool === 'submit_workflow_report' && !wire.messages.some((m: { role: string }) => m.role === 'tool')
    const toolName = lookup ? 'read_workflow_material' : managerTool
    const args = lookup ? { section: 2, find: '已按要求准备输出' }
      : managerTool === 'dispatch_workflow_agents' ? { assignments: [{ id: 'generate' }],
        ...(managerCalls.length <= 2 && { orderedWorkItems: managerCalls.length === 1 ? ['章', ' 章'] : [] }) }
      : { outcome: 'complete', report: '主 Agent 已汇总 JSONL 交付。' }
    if (toolName) return { call: { name: toolName, args } }
    return { text: requests.length === 1 ? 'ALPHA_ASK_USER\n导出格式？' : '报告正文'.repeat(5000) + '已按要求准备输出' }
  })
  const runner = new ProductionRunner(store, executeAgent)
  const { id } = runner.start(flow('generate'), '确定导出格式')
  const first = await pendingQuestion(store, id, 'generate')
  assert.equal(store.run(id).status, 'waiting')
  assert.equal(first.question, '导出格式？')
  assert.equal(requests.length, 1)
  assert.ok(!JSON.parse(requests[0]).tools.some((tool: { function: { name: string } }) => tool.function.name === 'ask_user'))
  const reopened = new Store(store.directory, [])
  try {
    const resumed = new ProductionRunner(reopened, executeAgent)
    const stored = resumed.snapshot(id).subagents[0].questions![0]
    assert.deepEqual(stored, first)
    resumed.answer(id, stored.id, '自定义为 JSONL')
    const result = await completed(reopened, id)
    assert.equal(result.status, 'succeeded')
    assert.equal(result.subagents[0].questions![0].answer, '自定义为 JSONL')
    assert.deepEqual(managerCalls, ['dispatch_workflow_agents', 'dispatch_workflow_agents', 'dispatch_workflow_agents', 'submit_workflow_report', 'submit_workflow_report'])
    assert.equal(result.report, '主 Agent 已汇总 JSONL 交付。')
    assert.equal(requests.length, 2)
    assert.match(requests[1], /导出格式？/)
    assert.match(requests[1], /自定义为 JSONL/)
  } finally { reopened.close() }
})

test('clarification resumes the saved node after reopening, preserves earlier answers, and launches downstream once', async (t) => {
  const store = fixture(t)
  const workflow = flow('inspect', 'requirements', 'code')
  workflow.edges = [edge('inspect', 'requirements', 'always'), edge('requirements', 'code', 'success')]
  const calls: string[] = []
  const runner = new Runner(store, async ({ handoff, onText, onActivity }) => {
    calls.push(handoff!.metadata!.subagentId)
    if (calls.length === 1) return 'existing project'
    onActivity?.('扫描项目')
    onText?.('已读项目文件')
    throw new InputRequired('使用哪种语言？')
  })
  store.create(workflow)
  const { id } = runner.start(workflow, '实现计算器')
  const first = await pendingQuestion(store, id, 'requirements')
  assert.equal(store.run(id).status, 'waiting')
  assert.equal(store.run(id).finishedAt, undefined)
  runner.cancelAll()
  store.delete(workflow.id)

  const reopened = new Store(store.directory, [])
  try {
    const continued = new Runner(reopened, async ({ prompt, handoff, onText, onActivity }) => {
      calls.push(handoff!.metadata!.subagentId)
      if (handoff!.metadata!.subagentId === 'code') {
        assert.match(prompt, /需求已确认/)
        assert.match(prompt, /TypeScript/)
        assert.match(prompt, /命令行界面/)
        return 'implemented'
      }
      assert.match(prompt, /existing project/)
      assert.match(prompt, /实现计算器/)
      assert.match(prompt, /使用哪种语言？/)
      assert.match(prompt, /TypeScript/)
      assert.match(prompt, /已读项目文件/)
      if (!prompt.includes('命令行界面')) {
        onText?.('已选定语言')
        onActivity?.('检查依赖')
        const running = renderToStaticMarkup(createElement(WorkflowSubagentTranscript, { node: reopened.run(id).subagents[1], label: 'Agent' }))
        assert.match(running, /使用哪种语言？[\s\S]*TypeScript[\s\S]*检查依赖[\s\S]*class="agent-phase"/)
        throw new InputRequired('希望使用什么界面？')
      }
      assert.match(prompt, /已读项目文件\n\n已选定语言/)
      onActivity?.('准备交付')
      return '需求已确认'
    })
    assert.throws(() => continued.answer(id, first.id, '  '))
    assert.throws(() => continued.answer(id, first.id, 'TypeScript', () => { throw new Error('rollback') }))
    assert.equal(reopened.run(id).subagents[1].questions?.[0].answer, undefined)
    continued.answer(id, first.id, 'TypeScript')
    const second = await pendingQuestion(reopened, id, 'requirements')
    const waiting = renderToStaticMarkup(createElement(WorkflowSubagentTranscript, {
      node: reopened.run(id).subagents[1], label: 'Agent', onAnswer: async () => {},
    }))
    assert.doesNotMatch(waiting, /class="agent-phase"/)
    assert.match(waiting, /扫描项目[\s\S]*已读项目文件[\s\S]*使用哪种语言？[\s\S]*TypeScript[\s\S]*已选定语言[\s\S]*检查依赖[\s\S]*希望使用什么界面？[\s\S]*<textarea/)
    assert.notEqual(first.id, second.id)
    continued.answer(id, first.id, 'TypeScript')
    assert.throws(() => continued.answer(id, first.id, 'Python'), /已结束/)
    continued.answer(id, second.id, '命令行界面')
    const result = await completed(reopened, id)
    assert.equal(result.status, 'succeeded')
    const finished = renderToStaticMarkup(createElement(WorkflowSubagentTranscript, { node: result.subagents[1], label: 'Agent' }))
    assert.match(finished, /扫描项目[\s\S]*使用哪种语言？[\s\S]*TypeScript[\s\S]*检查依赖[\s\S]*希望使用什么界面？[\s\S]*命令行界面[\s\S]*准备交付[\s\S]*需求已确认/)
    assert.equal(finished.match(/已读项目文件/g)?.length, 1)
    assert.deepEqual(result.subagents[1].questions?.map(q => q.answer), ['TypeScript', '命令行界面'])
    assert.deepEqual(calls, ['inspect', 'requirements', 'requirements', 'requirements', 'code'])
  } finally {
    reopened.close()
  }
})

test('parallel Pi reviewer resumes the same loop round while another branch is running', async (t) => {
  const store = fixture(t)
  const workflow = flow('slow', 'review', 'join')
  workflow.edges = [edge('slow', 'join', 'always'), edge('review', 'join', 'always')]
  workflow.subagents[1].loop = { maxIterations: 3 }
  let release!: (value: string) => void
  const reviewMessages: A2AMessage[] = []
  const runner = new Runner(store, async ({ handoff, prompt }) => {
    if (prompt === 'slow') return new Promise<string>(resolve => { release = resolve })
    if (handoff!.metadata!.subagentId === 'join') return 'joined'
    if (prompt === 'review') return 'initial work'
    reviewMessages.push(handoff!)
    switch (reviewMessages.length) {
      case 1: return 'first report\nALPHA_REMAINING=1'
      case 2: throw new InputRequired('Target?')
      case 3: return 'second report\nALPHA_REMAINING=1'
      default: return 'done\nALPHA_REMAINING=0'
    }
  })
  const { id } = runner.start(workflow, '')
  const q = await pendingQuestion(store, id, 'review')
  assert.equal(store.run(id).status, 'running')
  runner.answer(id, q.id, 'Linux')
  for (let i = 0; i < 100 && !reviewMessages[2]; i++) await wait(5)
  assert.match(JSON.stringify(reviewMessages[2].parts), /Target\?/)
  assert.match(JSON.stringify(reviewMessages[2].parts), /Linux/)
  release('finished slow work')
  assert.equal((await completed(store, id)).status, 'succeeded')
  assert.equal(reviewMessages.length, 4)
  assert.equal(reviewMessages[3].taskId, undefined)
  assert.match(JSON.stringify(reviewMessages[3].parts), /第 3 轮/)
  assert.match(JSON.stringify(reviewMessages[3].parts), /second report/)
})

test('a paused workflow can be cancelled without executing its waiting subagents', async (t) => {
  const store = fixture(t)
  const runner = new Runner(store, async () => { throw new InputRequired('Which feature?') })
  const { id } = runner.start(flow('first', 'second'), '')
  const question = await pendingQuestion(store, id, 'second')
  const cancelled = runner.cancel(id)
  assert.equal(cancelled.status, 'cancelled')
  assert.ok(cancelled.subagents.every(node => node.status === 'cancelled'))
  assert.throws(() => runner.answer(id, question.id, 'search'), /已结束/)
})

test('a saved workspace supplies existing files to subagents and records their working directory', async (t) => {
  const store = fixture(t)
  const workspacePath = join(store.directory, '项目 A')
  mkdirSync(workspacePath)
  writeFileSync(join(workspacePath, 'source.txt'), 'workspace input')
  const draft = flow('first', 'second')
  draft.edges = [edge('first', 'second', 'success')]
  store.create(draft, realpathSync.native(workspacePath))
  const workflow = store.workflow(draft.id)
  const runner = new Runner(store, async ({ cwd, prompt }) => {
    if (prompt === 'first') {
      writeFileSync(join(cwd, 'artifact.txt'), readFileSync(join(cwd, 'source.txt')))
      return 'saved'
    }
    return readFileSync(join(cwd, 'artifact.txt'), 'utf8')
  })
  const result = await completed(store, runner.start(workflow, '').id)
  assert.equal(result.directory, realpathSync.native(workspacePath))
  assert.equal(result.subagents[1].output, 'workspace input')
  assert.equal(readFileSync(join(workspacePath, 'artifact.txt'), 'utf8'), 'workspace input')
})

test('clearing a workspace uses a fresh run directory and a missing selection fails before queuing', async (t) => {
  const store = fixture(t)
  const workspacePath = join(store.directory, 'project')
  mkdirSync(workspacePath)
  const saved = store.create(flow('node'), realpathSync.native(workspacePath))
  renameSync(workspacePath, workspacePath + '-moved')
  const runner = new Runner(store, async ({ cwd }) => cwd)
  assert.throws(() => runner.start(saved, ''))
  assert.equal(existsSync(workspacePath), false)
  assert.deepEqual(store.runs(), [])
  const cleared = store.create({ ...saved, id: 'portable' })
  const result = await completed(store, runner.start(cleared, '').id)
  assert.equal(result.directory, join(store.directory, 'runs', result.id))
  assert.equal(result.subagents[0].output, result.directory)
})

test('branches and joins resolve against matching parents, skip inactive paths, and preserve history', async (t) => {
  const store = fixture(t)
  const workflow = flow('join', 'fallback', 'right', 'unmatched', 'left', 'root')
  workflow.subagents[0] = { ...workflow.subagents[0], source: 'claude-desktop', model: 'join-model', reasoningEffort: 'high' }
  workflow.edges = [
    edge('root', 'left', 'success'),
    edge('root', 'right', 'contains', 'route-a'),
    edge('root', 'unmatched', 'contains', 'route-b'),
    edge('unmatched', 'fallback', 'always'),
    edge('left', 'join', 'always'),
    edge('right', 'join', 'success'),
    edge('fallback', 'join', 'always'),
  ]
  store.create(workflow)
  const prompts: string[] = []
  const messages: A2AMessage[] = []
  const runner = new Runner(store, async ({ prompt, source, model, reasoningEffort, handoff }) => {
    assert.ok(handoff)
    messages.push(handoff)
    prompts.push(prompt)
    if (prompt.startsWith('join')) {
      assert.equal(source, 'claude-desktop')
      assert.equal(model, 'join-model')
      assert.equal(reasoningEffort, 'high')
    } else {
      assert.equal(model, undefined)
      assert.equal(reasoningEffort, undefined)
    }
    return prompt.startsWith('root') ? 'route-a' : prompt.split('\n')[0] + '-output'
  })
  const { id } = runner.start(workflow, 'initial input')
  store.delete(workflow.id)
  const run = await completed(store, id)
  assert.equal(run.status, 'succeeded')
  assert.equal(run.subagents[0].model, 'join-model')
  assert.equal(run.subagents[0].reasoningEffort, 'high')
  assert.deepEqual(
    run.subagents.map((node) => node.status),
    ['succeeded', 'skipped', 'succeeded', 'skipped', 'succeeded', 'succeeded'],
  )
  assert.match(prompts.at(-1)!, /left-output/)
  assert.match(prompts.at(-1)!, /right-output/)
  assert.doesNotMatch(prompts.at(-1)!, /fallback/)
  assert.ok(prompts.every((prompt) => prompt.includes('initial input')))
  assert.ok(messages.every((message) => message.contextId === id && message.metadata?.runId === id))
  assert.equal(new Set(messages.map((message) => message.messageId)).size, prompts.length)
  const join = messages.find((message) => message.metadata?.subagentId === 'join')!
  assert.equal(join.role, 'user')
  assert.equal(join.kind, 'message')
  assert.deepEqual(
    join.parts.filter((part) => part.kind === 'data').map(({ data }) => (
      [data.subagentId, data.agent, data.status, data.artifact.name, data.artifact.artifactId, data.artifact.parts]
    )),
    ['left', 'right'].map((source) => [
      source, 'pi', 'succeeded', source, `${id}/${source}`, [{ kind: 'text', text: source + '-output' }],
    ]),
  )
})

test('failure edges receive error detail and always edges run after failure', async (t) => {
  const store = fixture(t)
  const workflow = flow('root', 'success', 'failure', 'always')
  workflow.edges = [
    edge('root', 'success', 'success'),
    edge('root', 'failure', 'failure'),
    edge('root', 'always', 'always'),
  ]
  const runner = new Runner(store, async ({ prompt, handoff }) => {
    if (prompt === 'root') throw new Error('test unavailable')
    const upstream = handoff?.parts.find((part) => part.kind === 'data')
    assert.equal(upstream?.data.status, 'failed')
    assert.equal(upstream?.data.artifact.parts[0].text, 'test unavailable')
    return prompt
  })
  const run = await completed(store, runner.start(workflow, '').id)
  assert.equal(run.status, 'failed')
  assert.deepEqual(
    run.subagents.map((node) => node.status),
    ['failed', 'skipped', 'succeeded', 'succeeded'],
  )
  assert.match(run.subagents[2].output!, /test unavailable/)
})

test('review loops persist settings, pass findings to the next round, and route the final report', async (t) => {
  const store = fixture(t)
  const draft = flow('review', 'publish')
  draft.subagents[0].loop = { maxIterations: 4 }
  draft.edges = [edge('review', 'publish', 'contains', 'ready')]
  store.create(parseWorkflow({ ...draft }))
  const workflow = store.workflow(draft.id)
  assert.deepEqual(workflow.subagents[0].loop, { maxIterations: 4 })
  const prompts: string[] = []
  const messages: A2AMessage[] = []
  const runner = new Runner(store, async ({ prompt, cwd, handoff }) => {
    assert.ok(handoff)
    messages.push(handoff)
    prompts.push(prompt)
    if (prompts.length === 1) {
      assert.doesNotMatch(prompt, /ALPHA_REMAINING/)
      return 'initial draft'
    }
    if (prompts.length === 2) {
      assert.match(prompt, /本 subagent 执行结果\ninitial draft/)
      writeFileSync(join(cwd, 'review.txt'), 'first fix')
      return 'one unresolved item\r\nGOAT_REMAINING=1'
    }
    if (prompts.length === 3) {
      assert.equal(readFileSync(join(cwd, 'review.txt'), 'utf8'), 'first fix')
      return 'ready to publish\nALPHA_REMAINING=0'
    }
    return 'published'
  })
  const run = await completed(store, runner.start(workflow, 'release', undefined, 'external-context').id)
  assert.equal(run.status, 'succeeded')
  assert.equal(run.subagents[0].iteration, 2)
  assert.equal(run.subagents[0].output, 'ready to publish')
  assert.equal(prompts.length, 4)
  for (const prompt of prompts.slice(1, 3)) {
    assert.match(prompt, /N 只统计本 subagent 仍需修复的问题数/)
    assert.match(prompt, /交给其他 subagent 的工作不计入 N/)
  }
  assert.match(prompts[2], /one unresolved item/)
  assert.ok(prompts.every((prompt) => prompt.includes('release')))
  assert.match(prompts[3], /ready to publish/)
  assert.doesNotMatch(prompts[3], /ALPHA_REMAINING|one unresolved item/)
  assert.ok(messages.every((message) => message.contextId === 'external-context'))
  assert.notEqual(messages[1].messageId, messages[2].messageId)
  assert.match(JSON.stringify(messages[1].parts), /第 1 轮/)
  assert.match(JSON.stringify(messages[2].parts), /第 2 轮/)
  assert.equal(JSON.stringify(messages[2].parts).split('one unresolved item').length - 1, 1)
  assert.doesNotMatch(JSON.stringify(messages[3].parts), /ALPHA_REMAINING|one unresolved item/)
  const report = messages[3].parts.find((part) => part.kind === 'data')?.data
  assert.equal(report?.agent, 'pi')
  assert.equal(report?.artifact.parts[0].text, 'ready to publish')
})

test('one review round runs after the node has delivered its initial result', async (t) => {
  const store = fixture(t)
  const workflow = flow('write')
  workflow.subagents[0].loop = { maxIterations: 1 }
  const phases: boolean[] = []
  const runner = new Runner(store, async ({ prompt, loopReport }) => {
    phases.push(!!loopReport)
    if (!loopReport) return 'draft'
    assert.match(prompt, /本 subagent 执行结果\ndraft/)
    return 'corrected draft\nALPHA_REMAINING=0'
  })
  const run = await completed(store, runner.start(workflow, '').id)
  assert.deepEqual(phases, [false, true])
  assert.equal(run.subagents[0].iteration, 1)
  assert.equal(run.subagents[0].output, 'corrected draft')
})

test('review loops fail on exhaustion or malformed results and follow failure branches', async (t) => {
  const store = fixture(t)
  const workflow = flow('review', 'publish', 'triage')
  workflow.subagents[0].loop = { maxIterations: 2 }
  workflow.edges = [edge('review', 'publish', 'success'), edge('review', 'triage', 'failure')]
  for (const [reply, rounds, message] of [
    ['still broken\nALPHA_REMAINING=2', 2, '仍有 2 个问题'],
    ['unverified', 1, '缺少有效的剩余问题数'],
  ] as const) {
    const runner = new Runner(store, async ({ prompt }) => prompt.startsWith('review') ? reply : prompt)
    const run = await completed(store, runner.start(workflow, '').id)
    assert.equal(run.status, 'failed')
    assert.equal(run.subagents[0].iteration, rounds)
    assert.deepEqual(run.subagents.map((node) => node.status), ['failed', 'skipped', 'succeeded'])
    assert.ok(run.subagents[2].output?.includes(message))
    assert.ok(run.subagents[2].output?.includes(reply.split('\n')[0]))
  }
})

test('cancelling an active review prevents further rounds and preserves the latest completed report', async (t) => {
  const store = fixture(t)
  const workflow = flow('review')
  workflow.subagents[0].loop = {}
  let rounds = 0
  let notifyStarted!: () => void
  const started = new Promise<void>((resolve) => { notifyStarted = resolve })
  const runner = new Runner(store, async ({ signal, loopReport }) => {
    if (!loopReport) return 'initial work'
    rounds++
    if (rounds === 1) return 'first review\nALPHA_REMAINING=1'
    notifyStarted()
    await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
    return 'late reply\nALPHA_REMAINING=1'
  })
  const { id } = runner.start(workflow, '')
  await started
  assert.equal(store.run(id).subagents[0].iteration, 2)
  runner.cancel(id)
  await wait(10)
  const result = store.run(id)
  assert.equal(result.status, 'cancelled')
  assert.equal(result.subagents[0].output, 'first review')
  assert.equal(rounds, 2)
})

test('an uncapped review continues until the agent reports no remaining issues', async (t) => {
  const store = fixture(t)
  const draft = flow('review')
  draft.subagents[0].loop = {}
  store.create(parseWorkflow({ ...draft }))
  const workflow = store.workflow(draft.id)
  assert.deepEqual(workflow.subagents[0].loop, {})
  let rounds = 0
  const runner = new Runner(store, async ({ loopReport }) => {
    if (!loopReport) return 'initial work'
    rounds++
    return rounds <= 51 ? 'needs work\nALPHA_REMAINING=1' : 'verified\nALPHA_REMAINING=0'
  })
  const run = await completed(store, runner.start(workflow, '').id)
  assert.equal(run.subagents[0].status, 'succeeded')
  assert.equal(run.subagents[0].iteration, 52)
  assert.equal(run.subagents[0].output, 'verified')
})

test('review loop limits are validated when saving and starting workflows', (t) => {
  const store = fixture(t)
  const runner = new Runner(store, async () => '')
  const draft = flow('review')
  for (const maxIterations of [0, -1, 1.5, 51, NaN]) {
    draft.subagents[0].loop = { maxIterations }
    assert.throws(() => parseWorkflow({ ...draft }), /循环轮数/)
    assert.throws(() => runner.start(draft, ''), /循环轮数/)
  }
  assert.deepEqual(store.runs(), [])
})

test('cancellation aborts the agent and ignores late completion', async (t) => {
  const store = fixture(t)
  let markStarted!: () => void
  const started = new Promise<void>((resolve) => {
    markStarted = resolve
  })
  const runner = new Runner(store, async ({ signal }) => {
    const result = new Promise<string>((resolve) =>
      signal.addEventListener('abort', () => resolve('late')),
    )
    markStarted()
    return result
  })
  const id = runner.start(flow('a', 'b'), '').id
  await started
  assert.equal(runner.cancel(id).status, 'cancelled')
  await wait(10)
  assert.deepEqual(
    store.run(id).subagents.map((t) => [t.status, t.output]),
    [
      ['cancelled', undefined],
      ['cancelled', undefined],
    ],
  )
})

test('parallel branches respect the three-node limit and joins wait for the last parent', async (t) => {
  const store = fixture(t)
  const parents = ['a', 'b', 'c', 'd']
  const workflow = flow(...parents, 'join')
  workflow.edges = parents.map((source) => edge(source, 'join', 'always'))
  const pending = new Map<string, (output: string) => void>()
  const joinPrompts: string[] = []
  const runner = new Runner(store, async ({ prompt }) => {
    if (prompt.startsWith('join')) {
      joinPrompts.push(prompt)
      return 'joined'
    }
    return new Promise<string>((resolve) => pending.set(prompt, resolve))
  })
  const id = runner.start(workflow, '').id
  const started = async (name: string) => {
    for (let attempt = 0; !pending.has(name) && attempt < 100; attempt++) await wait(10)
    assert.ok(pending.has(name), name + ' never started')
  }
  await started('c')
  assert.deepEqual([...pending.keys()], ['a', 'b', 'c'])
  assert.deepEqual(
    store.run(id).subagents.map((t) => t.status),
    ['running', 'running', 'running', 'queued', 'queued'],
  )
  pending.get('b')!('output-b')
  await started('d')
  pending.get('c')!('output-c')
  pending.get('d')!('output-d')
  await wait(10)
  assert.equal(joinPrompts.length, 0)
  pending.get('a')!('output-a')
  assert.equal((await completed(store, id)).status, 'succeeded')
  assert.equal(joinPrompts.length, 1)
  for (const parent of parents) assert.ok(joinPrompts[0].includes('output-' + parent))
})

test('stale edits are rejected and cycles are rejected before saving', (t) => {
  const store = fixture(t)
  const saved = store.create(flow('a', 'b'))
  store.update({ ...saved, name: 'latest' })
  assert.throws(() => store.update({ ...saved, name: 'stale' }), /其他窗口/)
  assert.equal(store.workflow(saved.id).name, 'latest')
  assert.throws(
    () => parseWorkflow({ ...saved, edges: [edge('a', 'b', 'always'), edge('b', 'a', 'always')] }),
    /循环/,
  )
})

test('reopening a database recovers abandoned runs and preserves workflow deletion', (t) => {
  const store = fixture(t)
  const workflow = flow('a', 'b')
  store.create(workflow)
  store.createRun(
    {
      id: 'interrupted-run',
      workflowId: workflow.id,
      workflowName: workflow.name,
      startedAt: new Date().toISOString(),
      status: 'running',
      input: '',
      subagents: [
        { subagentId: 'a', agentAlias: 'a', agent: 'pi', status: 'succeeded', output: 'saved output' },
        { subagentId: 'b', agentAlias: 'b', agent: 'pi', status: 'running' },
      ],
    },
    workflow,
  )
  store.delete(workflow.id)
  const deadProcess = spawnSync(process.execPath, ['-e', ''], { windowsHide: true })
  assert.equal(deadProcess.status, 0)
  const path = join(store.directory, 'workflow-sessions', 'interrupted-run.json')
  const session = JSON.parse(readFileSync(path, 'utf8'))
  writeFileSync(path, JSON.stringify({ ...session, owner: deadProcess.pid }))
  const reopened = new Store(store.directory, [workflow])
  try {
    assert.deepEqual(reopened.workflows(), [])
    const record = reopened.run('interrupted-run')
    assert.equal(record.status, 'cancelled')
    assert.ok(record.finishedAt)
    assert.equal(record.subagents[0].output, 'saved output')
    assert.equal(record.subagents[1].status, 'cancelled')
  } finally {
    reopened.close()
  }
})

test('main agent dispatches only ready subagents and receives the real reports before summarizing', async t => {
  const store = fixture(t)
  const workflow = flow('first', 'second', 'skip')
  workflow.edges = [edge('first', 'second', 'success'), edge('first', 'skip', 'failure')]
  const turns: string[][] = []
  const runner = new ProductionRunner(store, async ({ handoff, prompt }) => {
    const id = handoff!.metadata!.subagentId
    assert.ok(prompt.includes(`requirement:${id}`))
    return `result:${id}`
  }, async ({ run, ready }) => {
    turns.push(ready)
    if (ready.length) {
      if (ready[0] === 'second') assert.equal(run.subagents[0].output, 'result:first')
      return { assignments: ready.map(id => ({ id, instruction: `requirement:${id}` })) }
    }
    assert.deepEqual(run.subagents.map(sub => sub.status), ['succeeded', 'succeeded', 'skipped'])
    return { fulfilled: true, report: run.subagents.flatMap(sub => sub.output ?? []).join(';') }
  })
  const run = await completed(store, runner.start(workflow, '').id)
  assert.deepEqual(turns, [['first'], ['second'], []])
  assert.equal(run.report, 'result:first;result:second')
})

test('ordered work items complete whole workflow passes, retain handoffs and resume the second item', async t => {
  const store = fixture(t)
  const workflow = flow('writer', 'artist', 'review', 'onError')
  workflow.edges = [edge('writer', 'artist', 'success'), edge('artist', 'review', 'success'), edge('review', 'onError', 'failure')]
  const calls: string[] = []
  const workItems = ['第7章', '第8章']
  const createRunner = (db: Store) => new ProductionRunner(db, async ({ handoff, prompt }) => {
    const role = handoff!.metadata!.agentAlias
    const item = workItems.find((name, i) => prompt.includes(`当前交付项（${i + 1}/2）\n${name}`))
    calls.push(`${item}/${role}`)
    if (item === '第8章' && role === 'writer') {
      assert.ok(handoff!.parts.some(part => part.kind === 'data' && part.data.artifact.parts[0].text === '第7章/review'))
      assert.equal(handoff!.metadata!.templateId, 'writer')
      if (!prompt.includes('接续已验收的结尾')) throw new InputRequired('如何承接？')
    }
    return `${item}/${role}`
  }, async ({ run, ready }) => ready.length
    ? { assignments: ready.map(id => ({ id })), ...(run.orderedWorkItems === undefined && { orderedWorkItems: workItems }) }
    : { report: '两章验收完毕', fulfilled: true })
  const runner = createRunner(store)
  const { id } = runner.start(workflow, '按序完成第7章、第8章的整体制作')
  for (let attempt = 0; attempt < 100 && store.run(id).status !== 'waiting'; attempt++) await wait(10)
  const pending = store.run(id)
  assert.equal(pending.status, 'waiting')
  const secondWriter = pending.subagents.find(node => node.templateId === 'writer')!
  assert.deepEqual(calls, ['第7章/writer', '第7章/artist', '第7章/review', '第8章/writer'])
  const reopened = new Store(store.directory, [])
  try {
    createRunner(reopened).answer(id, secondWriter.questions![0].id, '接续已验收的结尾')
    const result = await completed(reopened, id)
    assert.equal(result.status, 'succeeded')
    assert.deepEqual(result.subagents.filter(node => node.status === 'succeeded').map(node => node.output),
      workItems.flatMap(item => ['writer', 'artist', 'review'].map(role => `${item}/${role}`)))
    assert.equal(new Set(result.subagents.map(node => node.subagentId)).size, 8)
    assert.deepEqual(reopened.runWorkflow(id), JSON.parse(JSON.stringify(workflow)))
  } finally { reopened.close() }
})

test('later planned chapters retain role requirements and the accepted chapter on resume', async t => {
  const store = fixture(t)
  const workflow = flow('writer', 'artist', 'review')
  workflow.edges = [edge('writer', 'artist', 'success'), edge('artist', 'review', 'success')]
  const items = ['第7章', '第8章']
  const calls: string[] = []
  const createRunner = (db: Store) => new ProductionRunner(db, async ({ handoff, prompt }) => {
    const role = handoff!.metadata!.agentAlias
    const item = handoff!.metadata!.templateId ? items[1] : items[0]
    calls.push(`${item}/${role}`)
    if (role === 'writer') assert.match(prompt, /每章对白都要带时间戳/)
    else assert.doesNotMatch(prompt, /每章对白都要带时间戳/)
    if (item === items[1] && role === 'writer') {
      assert.ok(handoff!.parts.some(part => part.kind === 'data' && part.data.artifact.parts[0].text === '第7章/review'))
      assert.doesNotMatch(prompt, /首章专属指令/)
      if (!prompt.includes('从码头开始')) throw new InputRequired('从哪里开始？')
    }
    return `${item}/${role}`
  }, async ({ ready, run }) => {
    if (ready.length) return { assignments: ready.map(id => ({ id, ...(id === 'writer' && { instruction: '首章专属指令' }) })),
      ...(run.orderedWorkItems === undefined && { orderedWorkItems: items }) }
    return { report: '两章验收完毕', fulfilled: true }
  })
  const { id } = createRunner(store).start(workflow, '做第7章、第8章', undefined, undefined, undefined, undefined,
    [{ subagentId: 'writer', instruction: '每章对白都要带时间戳' }])
  for (let i = 0; i < 100 && store.run(id).status !== 'waiting'; i++) await wait(10)
  const pending = store.run(id)
  assert.equal(pending.status, 'waiting')
  assert.deepEqual(pending.orderedWorkItems, items)
  const reopened = new Store(store.directory, [])
  try {
    createRunner(reopened).answer(id, pending.subagents[3].questions![0].id, '从码头开始')
    const result = await completed(reopened, id)
    assert.equal(result.status, 'succeeded')
    assert.equal(result.report, '两章验收完毕')
    assert.deepEqual(result.subagents.slice(0, 3), pending.subagents.slice(0, 3))
    assert.deepEqual(calls, ['第7章/writer', '第7章/artist', '第7章/review', '第8章/writer', '第8章/writer', '第8章/artist', '第8章/review'])
  } finally { reopened.close() }
})

test('queued recipients with the same role identify their work item and receive only their own mail', async t => {
  const store = fixture(t)
  const workflow = flow('writer', 'artist')
  workflow.edges = [edge('writer', 'artist', 'success')]
  const items = ['第7章', '第8章']
  const runner = new ProductionRunner(store, async ({ handoff, prompt }) => {
    if (handoff!.metadata!.subagentId === 'writer' && !prompt.includes('可以继续')) throw new InputRequired('继续？')
    return prompt.includes('使用蓝色') ? '蓝色' : '原色'
  }, async ({ run, ready }) => ready.length
    ? { assignments: ready.map(id => ({ id })), ...(!run.orderedWorkItems && { orderedWorkItems: items }) }
    : { fulfilled: true, report: 'done' })
  const { id } = runner.start(workflow, '逐章制作')
  const question = await pendingQuestion(store, id, 'writer')
  const artists = runner.notificationTargets([id]).filter(target => target.name === 'artist')
  assert.deepEqual(artists.map(target => target.workItem), items)
  await runner.notify([id], artists[1].address, '使用蓝色', 'art-note')
  runner.answer(id, question.id, '可以继续')
  const result = await completed(store, id)
  assert.deepEqual(result.subagents.filter(node => node.agentAlias === 'artist').map(node => node.output), ['原色', '蓝色'])
})

test('failure in the first work item skips subsequent passes', async t => {
  const store = fixture(t)
  const workflow = flow('writer', 'review')
  workflow.edges = [edge('writer', 'review', 'success')]
  const runner = new ProductionRunner(store, async () => { throw new Error('首章失败') }, async ({ ready, run }) => ready.length
    ? { assignments: ready.map(id => ({ id })), ...(!run.orderedWorkItems && { orderedWorkItems: ['一', '二', '三'] }) }
    : { report: '首章失败', fulfilled: true })
  const run = await completed(store, runner.start(workflow, '三项交付').id)
  assert.equal(run.status, 'failed')
  assert.deepEqual(run.subagents.map(node => node.status), ['failed', ...Array(5).fill('skipped')])
})

test('a partial delivery report cannot mark a successful batch as a successful run', async t => {
  const store = fixture(t)
  const runner = new ProductionRunner(store, async () => '先完成第一项', async ({ ready }) => ready.length
    ? { assignments: ready.map(id => ({ id })), orderedWorkItems: [] }
    : { report: '第二项未交付', fulfilled: false })
  const run = await completed(store, runner.start(flow('worker'), '两项交付').id)
  assert.equal(run.subagents[0].status, 'succeeded')
  assert.equal(run.report, '第二项未交付')
  assert.equal(run.status, 'failed')
})

test('invalid main agent dispatch cannot skip tasks or trigger a fallback', async t => {
  const store = fixture(t)
  let calls = 0
  const runner = new ProductionRunner(store, async () => { calls++; return '' }, async () => ({ assignments: [{ id: 'unknown' }] }))
  const run = await completed(store, runner.start(flow('only'), '').id)
  assert.equal(calls, 0)
  assert.equal(run.status, 'failed')
  assert.match(run.report!, /就绪/)
})

test('pause invalidates an outstanding main-agent decision, resume obtains a fresh one', async t => {
  const store = fixture(t)
  let release!: () => void
  let calls = 0
  const runner = new ProductionRunner(store, async () => { calls++; return 'ok' }, async ({ ready, signal }) => {
    if (!ready.length) return { fulfilled: true, report: 'done' }
    if (!release) await new Promise<void>(resolve => { release = resolve })
    return { assignments: ready.map(id => ({ id, instruction: signal.aborted ? 'stale' : 'fresh' })) }
  })
  const { id } = runner.start(flow('only'), '')
  while (!release) await wait(5)
  runner.pause(id)
  runner.resume(id)
  release()
  const run = await completed(store, id)
  assert.equal(calls, 1)
  assert.deepEqual(run.subagents[0].instructions, ['fresh'])
  assert.equal(run.report, 'done')
})

test('long handoffs keep one text budget and page original evidence across reviews and resumed questions', async t => {
  const store = fixture(t)
  const workflow = flow('source', 'other', 'review')
  workflow.subagents[2].loop = { maxIterations: 1 }
  workflow.edges = [edge('source', 'review', 'contains', 'MIDDLE'), edge('other', 'review', 'success')]
  const input = '需求'.repeat(16000)
  const evidence = 'a'.repeat(20000) + 'MIDDLE' + 'z'.repeat(20000)
  const first = new Runner(store, async ({ handoff, prompt, onText }) => {
    assert.ok(prompt.length <= workflowTextBudget)
    if (handoff!.metadata!.subagentId !== 'review') return evidence
    onText?.('进展'.repeat(10000))
    throw new InputRequired('还需要什么？')
  })
  const { id } = first.start(workflow, input)
  const question = await pendingQuestion(store, id, 'review')
  const reopened = new Store(store.directory, [])
  try {
    let calls = 0
    const resumed = new Runner(reopened, async ({ prompt, materialTool, loopReport }) => {
      calls++
      assert.ok(prompt.length <= workflowTextBudget)
      assert.match(prompt, /read_workflow_material/)
      assert.doesNotMatch(prompt, /MIDDLE/)
      const page = async (section: number, offset = 0) => {
        const result = await materialTool!.execute('read', { section, offset })
        assert.equal(result.content[0].type, 'text')
        return JSON.parse(result.content[0].text) as { text: string; nextOffset: number | null }
      }
      const index = (await page(0)).text
      assert.match(index, /上游 subagent「other」/)
      assert.match(index, /结合先前进展/)
      assert.match(prompt, /记得约束/)
      const number = index.match(loopReport ? /\[(\d+)\] 本 subagent 执行结果/ : /\[(\d+)\] 上游 subagent「source」/)![1]
      const middle = await page(Number(number), 19000)
      assert.match(middle.text, /MIDDLE/)
      assert.ok(middle.text.length <= 4096)
      assert.equal(middle.nextOffset, 23096)
      if (loopReport) assert.match(prompt, /ALPHA_REMAINING/)
      return loopReport ? '交付完成\nALPHA_REMAINING=0' : evidence
    })
    resumed.answer(id, question.id, '记得约束')
    const run = await completed(reopened, id)
    assert.equal(run.status, 'succeeded', run.subagents[2].error)
    assert.equal(calls, 2)
    assert.equal(run.subagents[0].output, evidence)
  } finally {
    reopened.close()
  }
})

test('a wide join keeps its goal and final instruction inline and can locate an omitted dependency', async () => {
  const entries = Array.from({ length: 500 }, (_, i) => ({ label: '证据-' + i, text: '检查记录'.repeat(400) + '结论-' + i }))
  const header = '工作目标与约束'
  const { prompt, compact } = workflowContext(entries, header)
  assert.equal(compact, true)
  assert.ok(prompt.length <= workflowTextBudget)
  assert.ok(prompt.startsWith(header))
  assert.match(prompt, /结论-499/)
  assert.doesNotMatch(prompt, /结论-250/)
  const reader = workflowMaterialTool(() => entries)
  const directory = await reader.execute('index', { section: 0, find: '证据-250' })
  assert.equal(directory.content[0].type, 'text')
  assert.match(JSON.parse(directory.content[0].text).text, /\[251\] 证据-250/)
  const result = await reader.execute('evidence', { section: 251, find: '结论-250' })
  assert.equal(result.content[0].type, 'text')
  assert.match(JSON.parse(result.content[0].text).text, /结论-250$/)
})
