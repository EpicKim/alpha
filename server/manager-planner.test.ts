import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import test from 'node:test'
import { autoAgentAlias, workflowSubagentAlias } from '../shared/agent-alias'
import type { ManagerMessage } from '../shared/manager'
import type { Discovery, Run } from '../shared/types'
import { configurePi, executeAgent, executeManagerTask } from './agents'
import { EgoBrowserRun } from './ego-browser'
import { assignSubagentAliases, planTurn, prepareNormalTurn } from './manager-planner'
import { liveManager, workflowNotificationTools } from './live-agent'
import { Manager } from './manager'
import { TestRunner as Runner } from './runner-fixture'
import { Store } from './store'
import { updateMemory } from './memory-store.js'
import { parseWorkflow } from './workflow'

function message(role: ManagerMessage['role'], text: string, runId?: string): ManagerMessage {
  return { id: crypto.randomUUID(), role, text, runId, createdAt: new Date().toISOString() }
}

test('normal chat discards a prepared workflow when the user steers it to a preview', async () => {
  const user = message('user', '创建发布流程')
  const turn = await prepareNormalTurn({ messages: [user], runs: [], signal: AbortSignal.timeout(3000),
    discovery: { selectedSource: null, sources: [], skills: [], agents: [{ id: 'pi', name: 'Pi', available: true, detail: '', defaultModel: 'default' }] } })
  assert.equal(turn.input, user.text)
  const args = { name: '发布', text: '准备发布流程', subagents: [
    { agentAlias: '构建', agent: 'pi', prompt: '构建应用', model: 'fixture', reasoningEffort: 'low' },
  ], edges: [] }
  await assert.rejects(() => turn.creationTool.execute('invalid', { workflow: {} }), /workflow 最小示例.*reasoningEffort/)
  assert.equal(turn.getCreated(), undefined)
  await liveManager.run({ choice: { source: 'claude', model: 'picked', reasoningEffort: 'high' } },
    () => turn.creationTool.execute('first', { workflow: args }))
  const created = turn.getCreated()
  assert.equal(created?.kind, 'save')
  assert.deepEqual(created.workflow.subagents.map(({ source, model, reasoningEffort }) => [source, model, reasoningEffort]), [
    ['claude', 'picked', 'low'],
  ])
  turn.onSteer(message('user', '先不执行，只给方案'))
  assert.equal(turn.getCreated(), undefined)
  await turn.creationTool.execute('second', { workflow: args })
  assert.equal(turn.getCreated()?.kind, 'reply')
  assert.match(turn.getCreated()!.text, /构建应用/)
})

test('subagents use explicit aliases and infer missing roles from their instructions', () => {
  for (const prompt of ['review', 'code review', '代码审查']) {
    assert.equal(workflowSubagentAlias({ prompt }), '审查员')
  }
  for (const prompt of ['提交', 'git commit', 'Commit changes']) {
    assert.equal(workflowSubagentAlias({ prompt }), '交付')
  }
  assert.equal(workflowSubagentAlias({ prompt: '提交代码到版本库' }), '交付')
  assert.equal(workflowSubagentAlias({ prompt: 'review', agentAlias: '质量负责人' }), '质量负责人')
  assert.equal(workflowSubagentAlias({ prompt: '第一轮工作', agentAlias: '专员' }), 'subagent')
  assert.equal(workflowSubagentAlias({ prompt: '第一轮工作' }), 'subagent')
  assert.equal(workflowSubagentAlias({ prompt: '第一轮工作', agentAlias: '数据专员' }), '数据专员')
  assert.equal(autoAgentAlias({ prompt: '第一步' }, 'subagent'), 'subagent')
})

test('a real Pi planning turn uses chat-scoped results, repairs invalid graphs, and respects review-only requests', async (t) => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'alpha-manager-test-')))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const codex = join(dir, 'codex')
  await mkdir(codex)
  for (const [key, value] of Object.entries({ CODEX_HOME: codex, ALPHA_DATA_DIR: dir })) {
    const original = process.env[key]
    process.env[key] = value
    t.after(() => {
      if (original === undefined) delete process.env[key]
      else process.env[key] = original
    })
  }
  const responses: unknown[] = []
  const requests: { tools?: { function: { name: string; parameters: { properties: Record<string, unknown>; required?: string[] } } }[]; messages: { role: string; content: unknown }[] }[] = []
  let beforeResponse: (() => Promise<void>) | undefined
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    requests.push(JSON.parse(body))
    const hook = beforeResponse
    beforeResponse = undefined
    await hook?.()
    const next = responses.shift()
    const tool = next && typeof next === 'object' && 'tool' in next
    const delta = tool ? { tool_calls: [{ index: 0, id: 'call-' + requests.length, type: 'function',
      function: { name: 'name' in next ? next.name : 'create_workflow', arguments: JSON.stringify('name' in next ? next.tool : { workflow: next.tool }) } }] } : { content: JSON.stringify(next) }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(
      'data: ' +
        JSON.stringify({
          id: 'fixture',
          object: 'chat.completion.chunk',
          model: 'fixture',
          choices: [{ index: 0, delta: { role: 'assistant', ...delta }, finish_reason: tool ? 'tool_calls' : 'stop' }],
        }) +
        '\n\n',
    )
    res.end('data: [DONE]\n\n')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port
  await writeFile(
    join(codex, 'config.toml'),
    `model_provider="fixture"
model="fixture"
[model_providers.fixture]
wire_api="chat"
base_url="${base}/v1"
experimental_bearer_token="test-planner-fixture-key"`,
  )

  await configurePi('codex')
  const previous: Run = {
    id: 'linked',
    workflowId: 'first',
    workflowName: '分析',
    startedAt: new Date().toISOString(),
    status: 'succeeded',
    input: '样本',
    subagents: [
      {
        subagentId: '1',
        status: 'succeeded',
        agentAlias: '数据专员',
        agent: 'pi',
        questions: [{ id: 'q1', question: '请说明样本范围', answer: '面向华东地区' }],
        output: '此前的结论是样本 A 更快。',
      },
    ],
  }
  const unrelated: Run = { ...previous, id: 'unrelated', input: 'DO_NOT_SHARE' }
  const discovery: Discovery = {
    selectedSource: 'codex',
    sources: [],
    agents: [
      { id: 'pi', name: 'Pi', available: true, detail: '', defaultModel: 'fixture-small' },
    ],
  }
  const messages = [
    message('user', '请分析样本'),
    message('assistant', '开始分析。', previous.id),
    message('user', '基于上次的结论生成试验报告。整理 subagent 别名用「资料编辑」。'),
  ]
  const preference = 'alpha 回复以「研究摘要」开头'
  await updateMemory({ action: 'add', content: preference })
  const signal = AbortSignal.timeout(20000)
  const browser = new EgoBrowserRun('planner-test', signal)
  t.after(() => browser.close())
  const execution = { chatId: 'planner-test', browserTools: browser.tools, cwd: dir, onSubagent: () => () => {} }
  const request = {
    execution, messages,
    discovery,
    runs: [previous, unrelated],
    signal,
  }
  const proposal = {
    action: 'run_once', text: '整理结论并撰写报告。',
    description: '说明含 test-planner-fixture-key',
    name: '试验报告',
    sourceRunIds: [previous.id],
    subagents: [
      { userAlias: '资料编辑', prompt: '整理历史结论', agent: 'pi', model: 'fixture-small', reasoningEffort: 'low' },
      { agentAlias: '报告审查负责人', prompt: '复查并修复报告中的问题', agent: 'pi', model: 'fixture-large', reasoningEffort: 'high', loop: { maxIterations: 3 } },
    ],
    edges: [{ source: 0, target: 1, condition: 'success' }],
  }
  responses.push({ tool: { ...proposal, edges: [...proposal.edges, { source: 1, target: 0 }] } }, { tool: proposal })
  const result = await planTurn(request)
  assert.equal(result.kind, 'launch')
  assert.equal(result.workflow.description, '说明含 [已隐藏凭据]')
  for (const { messages } of requests) {
    assert.ok(messages.some(message => ['system', 'developer'].includes(message.role) && JSON.stringify(message.content).includes(preference)))
    assert.ok(!messages.some(message => message.role === 'user' && JSON.stringify(message.content).includes(preference)))
  }
  assert.ok(!JSON.stringify(result).includes(preference))
  assert.match(result.input, /样本 A 更快/)
  assert.match(result.workflow.id, /^[a-z\d-]{36}$/)
  assert.equal(result.workflow.edges[0].source, result.workflow.subagents[0].id)
  assert.deepEqual(result.workflow.subagents[1].loop, { maxIterations: 3 })
  assert.equal(result.workflow.subagents[0].loop, undefined)
  assert.deepEqual(result.workflow.subagents.map(node => node.agentAlias), ['资料编辑', '审查员'])
  assert.ok(result.workflow.subagents[1].position.x > result.workflow.subagents[0].position.x)
  assert.deepEqual(
    result.workflow.subagents.map(({ agent, model, reasoningEffort }) => [agent, model, reasoningEffort]),
    [['pi', 'fixture-small', 'low'], ['pi', 'fixture-small', 'high']],
  )
  const planningTools = requests[0].tools?.map(tool => tool.function.name) ?? []
  assert.ok(planningTools.includes('memory'))
  assert.ok(planningTools.includes('create_workflow'))
  for (const name of ['read_file', 'write_file', 'run_terminal', 'spawn_agent', 'followup_task', 'send_message', 'browser_use']) {
    assert.ok(planningTools.includes(name), name)
  }
  const schema = (name: string) => requests[0].tools!.find(tool => tool.function.name === name)!.function.parameters
  const spawnSchema = schema('spawn_agent')
  assert.deepEqual(spawnSchema.required, ['task'])
  assert.ok('fork_turns' in spawnSchema.properties)
  for (const name of ['followup_task', 'send_message']) assert.ok(schema(name).required?.includes('agent_id'), name)
  assert.match(JSON.stringify(requests[0]), /此前的结论/)
  assert.match(JSON.stringify(requests[0]), /面向华东地区/)
  assert.match(JSON.stringify(requests[0]), /数据专员/)
  assert.match(JSON.stringify(requests[0]), /fixture-small/)
  assert.doesNotMatch(JSON.stringify(requests[0]), /DO_NOT_SHARE/)
  assert.match(JSON.stringify(requests[1]), /循环/)
  responses.push({ tool: { ...proposal, subagents: [{ ...proposal.subagents[0], reasoningEffort: undefined }, proposal.subagents[1]] } }, { tool: proposal })
  const preview = await planTurn({
    ...request,
    messages: [...messages, message('user', '这次只给方案。')],
  })
  assert.equal(preview.kind, 'reply')
  assert.match(preview.text, /资料编辑（pi · fixture-small · low）\n整理历史结论/)
  assert.match(preview.text, /审查员（pi · fixture-small · high · 最多复查 3 轮）/)
  assert.match(JSON.stringify(requests[3]), /reasoningEffort/)
  const question = { kind: 'question', text: '你希望报告面向哪类读者？' }
  responses.push(question)
  assert.deepEqual(await planTurn(request), question)
  responses.push({ tool: proposal })
  const clarified = await planTurn({
    ...request,
    messages: [
      ...messages,
      { ...message('assistant', question.text), kind: 'question' },
      message('user', '给产品经理看。'),
    ],
  })
  assert.equal(clarified.kind, 'launch')
  assert.match(clarified.input, /基于上次的结论生成试验报告。/)
  assert.match(clarified.input, /你希望报告面向哪类读者？/)
  assert.match(clarified.input, /给产品经理看。/)
  responses.push({ tool: { ...proposal, subagents: [{ ...proposal.subagents[0], agent: 'claude' }] } }, question)
  assert.deepEqual(await planTurn(request), question)
  assert.match(JSON.stringify(requests.at(-1)?.messages), /pi/)
  responses.push({ tool: { ...proposal, subagents: [{ ...proposal.subagents[0], reasoningEffort: 'invalid' }, proposal.subagents[1]] } }, question)
  assert.deepEqual(await planTurn(request), question)
  assert.match(JSON.stringify(requests.at(-1)?.messages.findLast(message => message.role === 'tool')?.content), /思考强度/)
  responses.push(...Array(2).fill({ ...proposal, kind: 'launch' }))
  await assert.rejects(() => planTurn(request), /必须调用 create_workflow/)
  const beforeAliases = requests.length

  const draft = structuredClone(result.workflow)
  draft.subagents[1].agentAlias = '  '
  responses.push(['质量负责人'])
  const manual = await assignSubagentAliases(parseWorkflow({ ...draft }))
  assert.deepEqual(manual.subagents.map(node => node.agentAlias), ['资料编辑', '审查员'])
  assert.match(JSON.stringify(requests.at(-1)), /复查并修复报告中的问题/)
  // A legacy client preserves existing aliases when it only moves a node.
  const moved = structuredClone(manual)
  moved.subagents[1].position.x += 10
  delete moved.subagents[1].agentAlias
  await assignSubagentAliases(moved, manual)
  assert.equal(moved.subagents[1].agentAlias, '审查员')
  assert.equal(requests.length, beforeAliases + 1)
  // Clearing an alias asks for a new one. Invalid model output falls back to the node's role.
  moved.subagents[1].agentAlias = ''
  responses.push({ invalid: true })
  await assignSubagentAliases(moved, manual)
  assert.equal(moved.subagents[1].agentAlias, '审查员')
  assert.equal(requests.length, beforeAliases + 2)
  moved.subagents[1].agentAlias = 'x'.repeat(65)
  assert.throws(() => parseWorkflow({ ...moved }), /别名.*64/)

  await t.test('the manager can reply, preview or reuse a saved workflow with chat-scoped input', async () => {
    const saved = { ...result.workflow, id: 'saved-report', name: '报告编辑' }
    const other = { ...saved, id: 'unselected-flow', name: '未选择的工作流' }
    const empty = { ...saved, id: 'empty-draft', subagents: [], edges: [] }
    const auto = { ...request, workflows: [other, empty, saved] }
    const selected = { ...auto, workspacePath: 'C:\\projects\\报告组\\', selectedWorkflowId: saved.id }
    const reuse = { kind: 'reuse', text: '使用报告编辑整理结论。', workflowId: saved.id, sourceRunIds: [previous.id] }
    responses.push({ ...reuse, workflowId: 'unknown' }, reuse)
    const matched = await planTurn(auto)
    assert.equal(matched.kind, 'reuse')
    assert.equal(matched.workflow, saved)
    assert.match(matched.input, /基于上次的结论生成试验报告/)
    assert.match(matched.input, /样本 A 更快/)
    const catalogRequest = JSON.stringify(requests.at(-2)?.messages)
    assert.match(catalogRequest, /saved-report/)
    assert.match(catalogRequest, /unselected-flow/)
    assert.match(catalogRequest, /整理历史结论/)
    assert.doesNotMatch(catalogRequest, /empty-draft/)

    const minimal = { ...auto, messages: [...messages, { ...message('user', '请整理报告'), minimalMode: true }] }
    responses.push(reuse, { tool: proposal })
    assert.equal((await planTurn(minimal)).kind, 'launch')
    assert.doesNotMatch(JSON.stringify(requests.at(-2)?.messages), /saved-report/)
    assert.match(JSON.stringify(requests.at(-1)), /可运行的工作流 ID/)

    const reply = { kind: 'reply', text: '可以，我可以解释报告编辑的用途。' }
    responses.push({ ...proposal, kind: 'launch' }, { ...reply, replyPurpose: 'discussion' })
    assert.deepEqual(await planTurn(selected), reply)
    assert.doesNotMatch(JSON.stringify(requests.at(-2)?.messages[0].content), /工作区 Agent，名称为/)
    assert.match(JSON.stringify(requests.at(-2)?.messages[0].content), /工作流的主 Agent.*固定分工.*交接.*subagent/)
    const selectedTools = requests.at(-2)?.tools
    assert.deepEqual(selectedTools?.map(tool => tool.function.name), planningTools)
    assert.deepEqual(requests.at(-1)?.tools?.map(tool => tool.function.name), ['create_workflow'])
    assert.match(JSON.stringify(requests.at(-1)), /用户已选定工作流/)
    assert.doesNotMatch(JSON.stringify(requests.at(-1)?.messages), /unselected-flow/)
    const normal = await prepareNormalTurn(request)
    responses.push('普通回复')
    await executeManagerTask('pi', normal.input, dir, signal, { ...execution, creationTool: normal.creationTool })
    assert.doesNotMatch(JSON.stringify(requests.at(-1)?.messages[0].content), /工作区 Agent，名称为/)
    assert.deepEqual(requests.at(-1)?.tools, selectedTools)

    responses.push({ name: 'write_file', tool: { path: 'coordination.txt', content: 'subagent 进度' } }, { ...reply, replyPurpose: 'discussion' })
    assert.deepEqual(await planTurn({ ...selected, messages: [...messages, message('user', '请记录subagent 进度')] }), reply)
    assert.equal(await readFile(join(dir, 'coordination.txt'), 'utf8'), 'subagent 进度')
    responses.push({ tool: proposal }, reuse)
    assert.equal((await planTurn(selected)).kind, 'reuse')
    assert.match(JSON.stringify(requests.at(-1)?.messages.at(-1)?.content), /reuse/)
    responses.push({ ...reuse, workflowId: other.id }, question)
    assert.deepEqual(await planTurn(selected), question)
    assert.match(JSON.stringify(requests.at(-1)), /可运行的工作流 ID/)

    const direct = { kind: 'direct', text: 'alpha 准备修改文件', input: '调整设置页的布局', sourceRunIds: [previous.id] }
    responses.push({ kind: 'reply', text: '我来修改设置页。' }, direct)
    const routed = await planTurn({ ...selected, messages: [...messages, message('user', '把设置页改为宫格布局')] })
    assert.equal(routed.kind, 'reuse')
    assert.equal(routed.workflow, saved)
    assert.equal(routed.text, '已启动「报告编辑」。')
    assert.match(routed.input, /调整设置页的布局/)
    assert.match(routed.input, /样本 A 更快/)

    const desktop = { kind: 'direct', requiredTool: 'desktop', text: '检查本机窗口', input: '在当前窗口输入，并查看更新的截图。' }
    responses.push(desktop, desktop, desktop)
    const directWindow = await planTurn({ ...request, messages: [message('user', '查看本机窗口')] })
    assert.equal(directWindow.kind, 'direct')
    assert.equal(directWindow.desktopOnly, true)
    assert.match(JSON.stringify(requests.at(-1)?.messages), /requiredTool 为 desktop/)
    const windowTask = await planTurn({ ...selected, messages: [message('user', '在当前应用窗口输入「完成」')] })
    assert.equal(windowTask.kind, 'reuse')
    assert.equal(windowTask.workflow, saved)
    assert.doesNotMatch(JSON.stringify(requests.at(-1)?.messages), /requiredTool 为 desktop/)
    assert.equal((await planTurn({ ...selected, messages: [message('user', '仅预览桌面任务方案')] })).kind, 'reply')

    responses.push(reuse)
    const review = await planTurn({ ...selected, messages: [message('user', '只给方案')] })
    assert.equal(review.kind, 'reply')
    assert.match(review.text, /报告编辑/)

    responses.push({ ...reuse, workflowId: empty.id })
    const unavailable = await planTurn({ ...auto, selectedWorkflowId: empty.id })
    assert.equal(unavailable.kind, 'reply')
    assert.match(unavailable.text, /请先添加(?:子 Agent|\s*subagent)/)
    assert.deepEqual(requests.at(-1)?.tools?.map(tool => tool.function.name), planningTools)
  })

  await t.test('selected workflow hands off named instructions and can leave a follow-up for the next node', async () => {
    const store = new Store(await mkdtemp(join(dir, 'relay-store-')), [])
    const saved = store.create({ ...result.workflow, id: 'targeted', name: '定向派工',
      subagents: result.workflow.subagents.map(node => ({ ...node, loop: undefined })) })
    const prompts: string[] = []
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const runner = new Runner(store, async ({ prompt }) => {
      prompts.push(prompt)
      if (prompts.length === 1) await gate
      return '本 subagent 已完成'
    })
    const manager = new Manager(store, runner, planTurn, async () => discovery)
    const turnDone = async () => {
      while (manager.get('relay').status === 'pending') { signal.throwIfAborted(); await wait(5) }
      assert.equal(manager.get('relay').status, 'ready', manager.get('relay').error)
    }
    try {
      const instruction = '核对全部引用页码'
      responses.push({ kind: 'reuse', workflowId: saved.id, text: '已启动', input: '整理报告',
        assignments: [{ subagentId: saved.subagents[1].id, instruction }] })
      manager.send('relay', 'start', '整理报告。审查员要核对全部引用页码。', dir, saved.id)
      await turnDone()
      const [run] = store.runs()
      // Same chat and active run, but the ordinary turn keeps its original tools.
      responses.push('普通回复')
      manager.send('relay', 'ordinary', '解释这个概念', dir, undefined, true)
      await turnDone()
      assert.ok(!JSON.stringify(requests.at(-1)?.tools).includes(run.id))
      const target = runner.notificationTargets([run.id]).find(target => target.status === 'queued')!
      assert.equal(target.subagentId, saved.subagents[1].id)
      const followup = '另外核对附件编号'
      responses.push({ name: 'send_message', tool: { agent_id: target.address, message: followup } },
        { kind: 'reply', replyPurpose: 'discussion', text: '已给审查员留言。' })
      manager.send('relay', 'followup', '告诉审查员另外核对附件编号。', dir, saved.id)
      await turnDone()
      assert.match(JSON.stringify(requests.at(-1)?.messages.findLast(item => item.role === 'tool')), /留言/)
      assert.equal(store.runs().length, 1)
      assert.equal(prompts.length, 1)
      assert.ok(!prompts[0].includes(instruction) && !prompts[0].includes(followup))
      release()
      while (!runner.snapshot(run.id).finishedAt) { signal.throwIfAborted(); await wait(5) }
      assert.equal(prompts.length, 2)
      assert.ok(prompts[1].includes(instruction) && prompts[1].includes(followup))
    } finally { release(); await manager.shutdown(); runner.cancelAll(); store.close() }
  })

  await t.test('a selected-workflow relay supersedes an outstanding tool call and withdraws cancelled messages', async () => {
    const store = new Store(await mkdtemp(join(dir, 'relay-store-')), [])
    // Observe dispatch itself, not the number of microtasks the supervisor needs.
    // Hold setup so the first notification still exercises delivery before registration.
    let dispatched = false, enter!: () => void
    const setup = new Promise<void>(resolve => { enter = resolve })
    const runner = new Runner(store, async request => {
      dispatched = true
      await setup
      return executeAgent(request)
    })
    let ready!: () => void, release!: () => void
    const started = new Promise<void>(resolve => { ready = resolve })
    const gate = new Promise<void>(resolve => { release = resolve })
    beforeResponse = () => { ready(); return gate }
    responses.push({ name: 'write_file', tool: { path: 'outdated.txt', content: '过时写入' } }, '已按新要求停止')
    try {
      const run = runner.start({ ...result.workflow, edges: [], subagents: [result.workflow.subagents[0]] }, '等候校对', undefined, undefined, undefined, dir)
      const [tool] = workflowNotificationTools([run.id], runner, () => 'message')
      const [queued] = runner.notificationTargets([run.id])
      assert.equal(queued.status, 'queued')
      while (!dispatched) await wait(5, undefined, { signal })
      const listing = await tool.execute('list', {})
      const block = listing.content[0]
      assert.equal(block.type, 'text')
      const [{ agent_id, status }] = JSON.parse(block.text)
      assert.equal(status, 'running')
      assert.equal(agent_id, queued.address)
      const early = tool.execute('before-registration', { agent_id: queued.address, message: '开工先核对标题' }, signal)
      enter()
      await started
      const sender = new AbortController()
      const withdrawn = tool.execute('old', { agent_id, message: '撤回的留言' }, sender.signal)
      sender.abort()
      await assert.rejects(withdrawn, { name: 'AbortError' })
      const receipt = tool.execute('current', { agent_id, message: '停止写文件' }, signal)
      release()
      for (const delivery of await Promise.all([early, receipt])) assert.match(JSON.stringify(delivery.content), /已收到/)
      while (!runner.snapshot(run.id).finishedAt) { signal.throwIfAborted(); await wait(5) }
      assert.equal(store.run(run.id).status, 'succeeded')
      assert.deepEqual(store.run(run.id).subagents[0].instructions, ['开工先核对标题', '停止写文件'])
      assert.match(JSON.stringify(requests.at(-1)?.messages), /开工先核对标题/)
      const wire = JSON.stringify(requests.at(-1)?.messages)
      assert.match(wire, /停止写文件/)
      assert.doesNotMatch(wire, /撤回的留言/)
      await assert.rejects(readFile(join(dir, 'outdated.txt')), { code: 'ENOENT' })
    } finally { enter(); release(); runner.cancelAll(); store.close() }
  })

  await t.test('a format correction keeps the tool receipt and cannot repeat a completed edit', async () => {
    const saved = result.workflow
    const edit = { name: 'edit_file', tool: { path: 'progress.txt', edits: [{ oldText: 'END', newText: '进度记录\nEND' }] } }
    await writeFile(join(dir, 'progress.txt'), 'END')
    const start = requests.length
    // The provider attempts the same edit again even though the repair request omits it.
    responses.push(edit, { kind: 'reply', text: '已记录。' }, edit, { kind: 'reply', replyPurpose: 'discussion', text: '已记录。' })
    const decision = await planTurn({ ...request, selectedWorkflowId: saved.id, workflows: [saved],
      messages: [message('user', '追加一条进度记录。')] })
    assert.deepEqual(decision, { kind: 'reply', text: '已记录。' })
    const repair = requests[start + 2]
    assert.ok(repair.messages.some(item => item.role === 'tool' && JSON.stringify(item.content).includes('Edited progress.txt')))
    assert.ok(!repair.tools?.some(tool => tool.function.name === 'edit_file'))
    assert.equal(await readFile(join(dir, 'progress.txt'), 'utf8'), '进度记录\nEND')
  })

  await t.test('selected workflow accepts a correction before the next tool or launch', async () => {
    const store = new Store(dir, [])
    const saved = store.create(result.workflow)
    const runner = new Runner(store, async () => assert.fail('preview must not start the workflow'))
    const manager = new Manager(store, runner, planTurn, async () => discovery)
    let acknowledge!: () => void, resume!: () => void
    const received = new Promise<void>(resolve => { acknowledge = resolve })
    const release = new Promise<void>(resolve => { resume = resolve })
    const start = requests.length
    beforeResponse = () => { acknowledge(); return release }
    const correction = '取消写入，这次只给方案。'
    try {
      responses.push({ name: 'write_file', tool: { path: 'cancelled.txt', content: '过时的操作' } },
        { kind: 'reuse', workflowId: saved.id, text: '执行' })
      manager.send('coordination', 'first', '记录进度后启动流程', dir, saved.id)
      await received
      manager.send('coordination', 'second', correction, dir, saved.id)
      resume()
      while (manager.get('coordination').status === 'pending') { signal.throwIfAborted(); await wait(5) }
      const chat = manager.get('coordination')
      assert.equal(chat.status, 'ready', chat.error)
      assert.equal(requests.length, start + 2)
      assert.ok(requests[start + 1].messages.some(item => item.role === 'user' && JSON.stringify(item.content).includes(correction)))
      assert.match(chat.messages.at(-1)!.text, /试验报告/)
      assert.deepEqual(store.runs(), [])
      await assert.rejects(readFile(join(dir, 'cancelled.txt')), { code: 'ENOENT' })
    } finally { resume(); await manager.shutdown(); store.close() }
  })

  await t.test('direct execution uses the manager tool and preserves the user context', async () => {
    const direct = { kind: 'direct', text: '我来生成文件。', input: '写入报告文件并核对内容。', sourceRunIds: [previous.id] }
    responses.push({ ...direct, sourceRunIds: [unrelated.id] }, { ...direct, agent: 'claude' })
    const decision = await planTurn(request)
    assert.equal(decision.kind, 'direct')
    assert.equal(decision.agent, 'pi')
    assert.match(JSON.stringify(requests.at(-1)), /引用的历史运行不在本次对话中/)
    for (const material of [direct.input, messages[0].text, messages[2].text, previous.subagents[0].output!]) {
      assert.ok(decision.input.includes(material))
    }
    assert.doesNotMatch(decision.input, /DO_NOT_SHARE/)
    assert.ok(!decision.input.includes(preference))

    responses.push(direct)
    const preview = await planTurn({ ...request, messages: [message('user', '仅预览')] })
    assert.equal(preview.kind, 'reply')
    assert.match(preview.text, /核对内容/)

    const calls = requests.length
    const unavailable = await planTurn({ ...request, discovery: { ...discovery, agents: [] } })
    assert.equal(unavailable.kind, 'reply')
    assert.match(unavailable.text, /「供应商」中添加或导入配置/)
    assert.equal(requests.length, calls)
  })

  await t.test('old constraints reach both planning and direct execution after model compaction', async () => {
    const long = [
      message('user', '保留 CSV 列顺序。' + 'x'.repeat(15000)),
      message('assistant', '已完成检查。' + 'y'.repeat(15000)),
      message('user', '继续校验。' + 'z'.repeat(15000)),
      message('assistant', '刚刚发现一个问题。' + 'w'.repeat(15000)),
      message('user', '修复这个问题'),
    ]
    const summary = '保留 CSV 列顺序。已完成检查。'
    const direct = { kind: 'direct', text: '准备修复。', input: '修复问题。' }
    const start = requests.length
    responses.push(summary, summary, summary, direct)
    const result = await planTurn({ ...request, messages: long })
    assert.equal(result.kind, 'direct')
    assert.match(result.input, /historySummary.*保留 CSV 列顺序/)
    const calls = requests.slice(start)
    assert.equal(calls.length, 4)
    for (const call of calls.slice(0, 3)) assert.deepEqual(call.tools ?? [], [])
    assert.match(JSON.stringify(calls.at(-1)?.messages), /historySummary/)
    assert.doesNotMatch(result.input, /xxxx/)
  })

  await t.test('manual node aliases fall back locally when Pi is unavailable', async () => {
    await rm(join(dir, 'pi.json'))
    const edited = structuredClone(result.workflow)
    edited.subagents[0].agentAlias = ''
    const calls = requests.length
    await assignSubagentAliases(edited)
    assert.equal(edited.subagents[0].agentAlias, workflowSubagentAlias({ ...edited.subagents[0], agentAlias: '' }))
    assert.equal(requests.length, calls)
  })
})
