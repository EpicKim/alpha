import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import { Type } from '@mariozechner/pi-ai'
import { discoverAgents, executeAgent, executeWorkflowSupervisor } from './agents'
import { planTurn } from './manager-planner'
import { TestRunner as Runner } from './runner-fixture'
import { discoverSkills, skillTools } from './skills'
import { Store } from './store'

// Capture Pi's outbound requests, including calls made through the ordinary runner.
test('manager and workflow subagents share the globally enabled skills', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'alpha-skills-'))
  const oldData = process.env.ALPHA_DATA_DIR, oldAgent = process.env.PI_CODING_AGENT_DIR
  process.env.ALPHA_DATA_DIR = dir
  process.env.PI_CODING_AGENT_DIR = dir
  const store = new Store(dir, [])
  t.after(async () => {
    store.close()
    if (oldData === undefined) delete process.env.ALPHA_DATA_DIR
    else process.env.ALPHA_DATA_DIR = oldData
    if (oldAgent === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = oldAgent
    await rm(dir, { recursive: true, force: true })
  })
  const ids = ['fixture-edit', 'fixture-review']
  for (const id of ids) {
    await mkdir(join(dir, 'skills', id), { recursive: true })
    await writeFile(join(dir, 'skills', id, 'SKILL.md'), `---\nname: ${id}\ndescription: Use ${id}\n---\nInstructions for ${id}.`)
  }
  const skills = await discoverSkills([join(dir, 'skills')])
  const reader = skillTools(skills)[0]
  assert.match(JSON.stringify(await reader.execute('call', { id: ids[0] })), /Instructions for fixture-edit/)
  await assert.rejects(() => reader.execute('call', { id: 'missing' }), /未启用/)

  const node = { agentAlias: '编辑', agent: 'pi', prompt: '编辑材料', model: 'fixture', reasoningEffort: 'low' }
  const proposal = { action: 'save_and_run', text: '创建流程', name: '发布', subagents: [
    { ...node, skillIds: ids }, { ...node, agentAlias: '发送', prompt: '发送结果' },
  ], edges: [] }
  const requests: { messages: { role: string; content: unknown }[]; tools?: { function: { name: string } }[] }[] = []
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    requests.push(JSON.parse(body))
    const call = requests.length === 1 ? { name: 'read_skill', args: { id: 'create-workflow' } }
      : requests.length === 2 ? { name: 'create_workflow', args: { workflow: proposal } } : undefined
    const delta = call ? { tool_calls: [{ index: 0, id: call.name, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) } }] } : { content: '完成' }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.end('data: ' + JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', model: 'fixture', choices: [
      { index: 0, delta: { role: 'assistant', ...delta }, finish_reason: call ? 'tool_calls' : 'stop' },
    ] }) + '\n\ndata: [DONE]\n\n')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`
  await writeFile(join(dir, 'pi.json'), JSON.stringify({ version: 2, imageOff: true, defaultSource: 'codex', configs: [{ version: 1, source: 'codex', key: 'skill-test-token', thinkingLevel: 'off', importedModels: [], model: {
    api: 'openai-completions', provider: 'openai', id: 'fixture', name: 'fixture', baseUrl, headers: {}, reasoning: false, input: ['text'],
    contextWindow: 128000, maxTokens: 4096, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  } }] }))
  const discovery = await discoverAgents(false)
  const signal = AbortSignal.timeout(20000)
  const plan = await planTurn({ discovery, runs: [], signal, execution: { cwd: dir, chatId: 'skills', browserTools: [] }, messages: [{ id: '1', role: 'user', text: '创建并运行工作流', createdAt: new Date().toISOString() }] })
  assert.equal(plan.kind, 'launch')
  const system = requests[0].messages.find(message => message.role === 'developer' || message.role === 'system')?.content
  assert.equal(typeof system, 'string')
  const catalog = JSON.parse(String(system).match(/<available_skills>\n(.+)\n<\/available_skills>/)![1])
  assert.deepEqual(catalog, (await discoverSkills()).map(({ id, description, file }) => ({ id, description, location: file })))
  const submit = requests[0].tools?.find(tool => tool.function.name === 'create_workflow')
  assert.ok(submit)
  assert.doesNotMatch(JSON.stringify(submit), /subagents|edges|reasoningEffort/)
  assert.doesNotMatch(String(system), /整理会议纪要/)
  const instructions = String(requests[1].messages.findLast(message => message.role === 'tool')?.content)
  assert.match(instructions, /整理会议纪要/)
  assert.match(instructions, /主 Agent 按固定分工派工并负责交接/)
  assert.match(instructions, /"subagents"/)
  assert.doesNotMatch(instructions, /节点|"nodes"/)
  const saved = store.create(plan.workflow)
  const runner = new Runner(store, executeAgent)
  const run = runner.start(saved, '')
  while (!runner.snapshot(run.id).finishedAt) { signal.throwIfAborted(); await wait(10) }
  assert.equal(runner.snapshot(run.id).status, 'succeeded')
  assert.ok(saved.subagents.every(node => !('skillIds' in node)))
  assert.equal(requests.length, 4)
  for (const request of requests.slice(2)) {
    const context = JSON.stringify(request.messages)
    assert.match(context, /工作流的 subagent/)
    for (const id of ids) assert.ok(context.includes(id))
    assert.ok(request.tools?.some(tool => tool.function.name === 'read_skill'))
  }
  const reply = await executeWorkflowSupervisor('按固定分工交接。', '调度下一步', signal, {
    name: 'dispatch', label: '派工', description: '派工', parameters: Type.Object({}),
    async execute() { return { content: [{ type: 'text', text: '已派工' }], details: {} } },
  })
  assert.equal(reply, '完成')
  assert.deepEqual(requests.at(-1)?.tools?.map(tool => tool.function.name), ['dispatch'])
  assert.doesNotMatch(JSON.stringify(requests.at(-1)?.messages), /available_skills|长期记忆/)
})
