import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import type { Workflow } from '../shared/types'
import type { executeManagerTask } from './agents'
import { describeContext } from './context-window'
import { Manager } from './manager'
import { toolReporter } from './tool-activity'
import { managerTurnChoice } from './manager-models'
import type { ManagerChoice } from '../shared/manager-models'
import { liveManager, notificationTools, registerChild } from './live-agent'
import type { PlannerDecision, planTurn } from './manager-planner'
import { spawnSubagent } from './subagents'
import { startCommand, stopTerminalJob } from './terminal-jobs'
import { TestRunner as Runner } from './runner-fixture'
import { Store } from './store'
import { parseWorkflow, validateForRun } from './workflow'

const discover = async () => ({ agents: [], sources: [], selectedSource: null })
const reply = { kind: 'reply', text: '回答' } as const
const workflow: Workflow = {
  id: 'flow-1', name: '整理材料', description: '', updatedAt: '', edges: [],
  subagents: [{ id: 'node', agentAlias: '整理', prompt: '整理资料', agent: 'pi', icon: 'write', position: { x: 0, y: 0 } }],
}
const launch: PlannerDecision = { kind: 'launch', text: '开始整理', workflow, input: '材料' }

function fixture(t: TestContext, planner: typeof planTurn, executeDirect?: typeof executeManagerTask,
  executeSubagent: ConstructorParameters<typeof Runner>[1] = async () => '整理结果') {
  const root = resolve(tmpdir())
  const directory = mkdtempSync(join(root, 'alpha-manager-test-'))
  const store = new Store(directory, [])
  let executions = 0
  const runner = new Runner(store, async request => {
    executions++
    return executeSubagent(request)
  })
  const manager = new Manager(store, runner, planner, discover, executeDirect)
  t.after(() => {
    manager.shutdown()
    runner.cancelAll()
    store.close()
    if (dirname(directory) === root && basename(directory).startsWith('alpha-manager-test-')) {
      rmSync(directory, { recursive: true, force: true })
    }
  })
  return { manager, runner, store, executions: () => executions }
}

async function until(check: () => boolean) {
  for (let i = 0; i < 200; i++) {
    if (check()) return
    await wait(5)
  }
  assert.fail('等待状态更新超时')
}

test('a pending turn survives redraw and resubmission, then launches one run and saves its workflow only on confirmation', async t => {
  let respond!: (value: PlannerDecision) => void
  let calls = 0
  const decision = new Promise<PlannerDecision>(resolve => { respond = resolve })
  const { manager, store, runner, executions } = fixture(t, async () => { calls++; return decision })
  const pending = manager.send('one', 'request-1', ' 请整理资料 ')
  assert.equal(pending.status, 'pending')
  assert.equal(store.chat('one')!.messages[0].text, '请整理资料')
  // A second service sharing the database cannot take over or duplicate this active turn.
  const secondStore = new Store(store.directory, [])
  const second = new Manager(secondStore, runner, async () => { throw new Error('duplicate turn') }, discover)
  try {
    assert.deepEqual(second.send('one', 'request-1', '请整理资料'), pending)
    assert.throws(() => second.send('one', 'request-1', '其他消息'), /另一条消息/)
    assert.throws(() => second.send('one', 'request-2', '并发消息'), /上一条消息/)
    respond(launch)
    await until(() => manager.get('one').status === 'ready' && store.runs()[0]?.status === 'succeeded')
    const complete = second.send('one', 'request-1', '请整理资料')
    assert.equal(complete.messages.length, 2)
    assert.equal(complete.messages[1].runId, store.runs()[0].id)
    assert.equal(complete.messages[1].workflowId, workflow.id)
    assert.equal(complete.messages[1].workflowSave, 'pending')
    assert.deepEqual(store.workflows(), [])
    assert.deepEqual(second.get('one'), complete)
    const runId = store.runs()[0].id
    const saved = second.decideWorkflowSave('one', runId, true)
    assert.equal(saved.messages[1].workflowSave, 'saved')
    assert.deepEqual(manager.decideWorkflowSave('one', runId, true), saved)
    assert.throws(() => manager.decideWorkflowSave('one', runId, false), /已处理/)
    assert.equal(calls, 1)
    assert.equal(executions(), 1)
    assert.equal(store.runs().length, 1)
    assert.equal(store.workflows().length, 1)
    assert.deepEqual(second.get('one'), saved)
    assert.equal(second.list()[0].status, 'ready')
    assert.equal('messages' in second.list()[0], false)
  } finally {
    second.shutdown()
    secondStore.close()
  }
})

test('a restart continues an interrupted chat from its last user request', async t => {
  let planning = 0
  const { manager, store } = fixture(t, async () => { planning++; return reply })
  manager.send('restart-chat', 'request', '完成任务')
  await until(() => manager.get('restart-chat').status === 'ready')
  store.saveChat({ ...manager.get('restart-chat'), status: 'error', error: '服务已停止' })
  const resumed = manager.continueAfterRestart('restart-chat')
  assert.equal(resumed.status, 'pending')
  assert.equal(resumed.messages.at(-1)?.text, '继续')
  await until(() => manager.get('restart-chat').status === 'ready')
  assert.equal(planning, 2)
})

test('deleting a chat removes its history and preserves neighboring chats', async t => {
  const { manager, store } = fixture(t, async () => reply)
  for (const id of ['first', 'second']) {
    manager.send(id, 'request', 'hello')
    assert.throws(() => manager.deleteChat(id), /请先暂停/)
    await until(() => manager.get(id).status === 'ready')
  }
  for (const id of ['first', 'second']) {
    store.saveContextText(id, 'reply', id + '-context', new Map([['tool/read', [id]]]))
    store.saveModelStep(id, 'request', '', 'manager', 1, '[]')
  }
  manager.deleteChat('first')
  assert.throws(() => manager.send('first', 'late', 'follow up', undefined, undefined, false, false, undefined, true), /会话已删除/)
  assert.throws(() => manager.get('first'), /会话不存在/)
  const reopened = new Store(store.directory, [])
  try {
    assert.deepEqual(reopened.chatSummaries().map(chat => chat.id), ['second'])
    for (const id of ['first', 'second']) {
      assert.deepEqual(reopened.contextItemText(id, id + '-context', 'tool', 'read'), id === 'first' ? undefined : [id])
      assert.equal(reopened.modelSteps(id, ['request'], '', 'manager', 10).steps.has('request'), id === 'second')
    }
  } finally { reopened.close() }
})

test('deletion preserves controls for active workflows and background terminals', async t => {
  let complete!: (output: string) => void
  const { manager, store } = fixture(t, async () => launch, undefined, () => new Promise(resolve => { complete = resolve }))
  manager.send('owner', 'request', 'launch')
  await until(() => !!complete)
  assert.throws(() => manager.deleteChat('owner'), /工作流/)
  complete('done')
  await until(() => !!store.runs()[0]?.finishedAt)
  const run = store.runs()[0]
  const job = await startCommand('owner', store.directory, 'node -e "setTimeout(() => {}, 30000)"', true, { dangerFullAccess: true })
  try { assert.throws(() => manager.deleteChat('owner'), /后台终端/) }
  finally { await stopTerminalJob('owner', job.info.id) }
  manager.deleteChat('owner')
  assert.deepEqual(store.run(run.id), run)
})

test('unread receipts persist per conversation and only match the observed completed reply', async t => {
  const { manager, store } = fixture(t, async () => reply)
  const a = mkdtempSync(join(store.directory, 'project-a-')), b = mkdtempSync(join(store.directory, 'project-b-'))
  const unread = (id: string, db = store) => db.chatSummaries().find(item => item.id === id)?.unreadReplyId
  for (const [id, path] of [['one', a], ['sibling', a], ['other', b]]) {
    manager.send(id, 'first', 'hello', path)
    assert.equal(unread(id), undefined)
    await until(() => manager.get(id).status === 'ready')
    assert.equal(unread(id), manager.get(id).messages.at(-1)!.id)
  }
  const first = unread('one')!, sibling = unread('sibling')!, other = unread('other')!
  manager.send('one', 'follow', 'follow-up', a)
  assert.equal(unread('one'), first)
  await until(() => manager.get('one').status === 'ready')
  const latest = unread('one')!
  assert.notEqual(latest, first)
  assert.equal(manager.markRead('one', first), false)
  assert.equal(manager.markRead('other', latest), false)
  assert.equal(unread('one'), latest)
  const before = manager.get('one')
  assert.equal(manager.markRead('one', latest), true)
  assert.equal(manager.markRead('one', latest), true)
  assert.deepEqual(manager.get('one'), before)
  // Neither polling nor a later snapshot write can undo a committed receipt.
  store.saveChat(before)
  const reopened = new Store(store.directory, [])
  try {
    assert.equal(unread('one', reopened), undefined)
    assert.equal(unread('sibling', reopened), sibling)
    assert.equal(unread('other', reopened), other)
  } finally { reopened.close() }
  manager.edit('sibling', 'first', 'edited', 'replacement')
  assert.equal(unread('sibling'), undefined)
  await until(() => manager.get('sibling').status === 'ready')
  assert.notEqual(unread('sibling'), sibling)
  assert.equal(manager.markRead('sibling', sibling), false)
})

test('a scheduled slot advances once after a failed JSON write and a retry from another service', async t => {
  const { manager, store } = fixture(t, async () => reply)
  const task = { id: 'slot-retry', name: 'Slot', workspacePath: '', prompt: 'test', modelChoice: { model: 'test' },
    enabled: true, nextRun: 1000, timing: { kind: 'interval' as const, anchor: 1000, hours: 1 } }
  store.saveSchedule(task)
  const advance = t.mock.method(store, 'saveSchedule', () => { throw new Error('disk full') })
  assert.throws(() => manager.startScheduled(task.id, 1000), /disk full/)
  advance.mock.restore()
  await until(() => manager.list()[0]?.status !== 'pending')
  const [first] = manager.list()
  const reopened = new Store(store.directory, [])
  const second = new Manager(reopened, new Runner(reopened, async () => ''), async () => reply, discover)
  try {
    second.startScheduled(task.id, 1000)
    assert.deepEqual(second.list().map(chat => chat.id), [first.id])
    assert.equal(reopened.schedule(task.id)?.nextRun, 3601000)
  } finally { await second.shutdown(); reopened.close() }
})

test('only a finished temporary run in the same chat can be saved or dismissed', async t => {
  let complete!: (output: string) => void
  const { manager, store } = fixture(t, async () => launch, undefined, () => new Promise(resolve => { complete = resolve }))
  manager.send('one', 'first', '创建工作流')
  await until(() => !!complete)
  const run = store.runs()[0]
  assert.throws(() => manager.decideWorkflowSave('one', run.id, true), /等待/)
  complete('done')
  await until(() => !!store.run(run.id).finishedAt)
  manager.send('other', 'second', '创建另一个工作流')
  await until(() => manager.get('other').status === 'ready')
  assert.throws(() => manager.decideWorkflowSave('other', run.id, true), /找不到/)
  const dismissed = manager.decideWorkflowSave('one', run.id, false)
  assert.equal(dismissed.messages[1].workflowSave, 'dismissed')
  assert.deepEqual(manager.decideWorkflowSave('one', run.id, false), dismissed)
  assert.throws(() => manager.decideWorkflowSave('one', run.id, true), /已处理/)
  assert.deepEqual(store.workflows(), [])
  assert.equal(store.runWorkflow(run.id).name, workflow.name)
})

test('direct work uses the configured manager and shares files across turns without creating a workflow', async t => {
  const calls: string[] = []
  const { manager, store } = fixture(t, async ({ messages }) => {
    return { kind: 'direct', agent: 'pi', text: '处理文件', input: messages.at(-1)!.text }
  }, async (agent, input, cwd) => {
    assert.equal(agent, 'pi')
    calls.push(cwd)
    const path = join(cwd, 'draft.txt')
    if (input === '读取') return readFile(path, 'utf8')
    await writeFile(path, input)
    return '已写入 draft.txt'
  })
  manager.send('direct', 'first', '草稿')
  await until(() => manager.get('direct').status === 'ready')
  const first = manager.get('direct')
  assert.equal(first.messages.at(-1)?.text, '已写入 draft.txt')
  assert.equal(first.messages.at(-1)?.workspacePath, calls[0])
  assert.deepEqual(manager.send('direct', 'first', '草稿'), first)
  manager.send('direct', 'second', '读取')
  await until(() => manager.get('direct').status === 'ready')
  assert.equal(manager.get('direct').messages.at(-1)?.text, '草稿')
  assert.equal(calls[0], calls[1])
  const project = realpathSync.native(mkdtempSync(join(store.directory, 'project-')))
  manager.send('direct', 'third', '新草稿', project)
  await until(() => manager.get('direct').status === 'ready')
  assert.equal(await readFile(join(project, 'draft.txt'), 'utf8'), '新草稿')
  assert.equal(calls.length, 3)
  assert.deepEqual(store.runs(), [])
  assert.deepEqual(store.workflows(), [])
})

test('saved context details follow the reply across store connections', async t => {
  const { manager, store } = fixture(t, async () => {
    const live = liveManager.getStore()!
    for (const body of ['first', 'second secret']) {
      const snapshot = describeContext({ messages: [{ role: 'user', content: body, timestamp: 0 }] },
        'model', 16000, '', '', { chatId: live.chatId, redact: text => text.replace('secret', '[隐藏]') })
      live.onContext!(snapshot, true)
    }
    return reply
  })
  manager.send('archive', 'user', '查看详情')
  await until(() => manager.get('archive').status === 'ready')
  const reader = new Store(store.directory, [])
  try {
    const message = reader.chat('archive')!.messages.at(-1)!
    const id = message.contextWindow!.latest.detailId!
    assert.deepEqual(reader.contextItemText('archive', id, 'chat', '第 1 轮'), ['用户\nsecond [隐藏]'])
    assert.equal(reader.contextItemText('other', id, 'chat', '第 1 轮'), undefined)
    assert.deepEqual(manager.contextItemText('archive', id, 'chat', '第 1 轮'), ['用户\nsecond [隐藏]'])
    manager.edit('archive', 'user', 'edited', '修改消息')
    assert.equal(manager.contextItemText('archive', id, 'chat', '第 1 轮'), undefined)
    await until(() => manager.get('archive').status === 'ready')
    assert.equal(reader.contextItemText('archive', id, 'chat', '第 1 轮'), undefined)
  } finally {
    reader.close()
  }
})

test('pausing a model request persists its estimate and the previous cache report in the same reply', async t => {
  const estimate = { model: 'test', capacity: 16000, used: 300, measured: false, items: [] }
  const { manager, store } = fixture(t, async ({ signal }) => {
    const emit = liveManager.getStore()!.onContext!
    emit(estimate, true)
    emit({ ...estimate, used: 400, cacheRead: 0, measured: true }, false)
    emit({ ...estimate, used: 800 }, true)
    emit({ ...estimate, used: 900 }, true)
    await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
    emit({ ...estimate, used: 999, cacheRead: 999, measured: true }, false)
    return reply
  })
  manager.send('cache', 'user', '开始')
  await until(() => manager.get('cache').messages.at(-1)?.contextWindow?.requests === 3)
  manager.pause('cache')
  await wait(0)
  const saved = store.chat('cache')!
  assert.equal(saved.status, 'paused')
  const context = saved.messages.at(-1)!.contextWindow!
  assert.deepEqual(context.latest, { ...estimate, used: 900 })
  assert.deepEqual(context.previousCache, { used: 400, cacheRead: 0 })
  assert.deepEqual(context.trend, [400, 800, 900])
})

test('sending instructions from pause continues once with the new message and original history', async t => {
  const { manager } = fixture(t, async ({ messages, signal }) => {
    if (messages.at(-1)?.id === 'original') {
      await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
    }
    return { kind: 'reply', text: messages.filter(message => message.role === 'user').map(message => message.text).join(' / ') }
  })
  manager.send('chat', 'original', '整理资料')
  manager.pause('chat')
  const send = () => manager.send('chat', 'followup', '按日期排序')
  assert.equal(send().status, 'pending')
  send()
  await until(() => manager.get('chat').status === 'ready')
  const { messages } = manager.get('chat')
  assert.equal(messages.filter(message => message.id === 'followup').length, 1)
  assert.equal(messages.at(-1)?.text, '整理资料 / 按日期排序')
})

test('auto-review starts a separate live reply and preserves both results', async t => {
  let finish!: () => void
  const paused = new Promise<void>(resolve => { finish = resolve })
  const { manager, store } = fixture(t, async () => ({ kind: 'direct', agent: 'pi', input: '修改代码', text: '' }),
    async (_agent, _input, _cwd, _signal, progress) => {
      progress.onActivity?.('修改代码')
      progress.onText?.('需要查看差异吗？')
      progress.onReviewStart?.('ALPHA_ASK_USER\n需要查看差异吗？')
      await paused
      progress.onText?.('审查完成。')
      return '审查完成。'
    })
  store.saveClientPreferences({ 'alpha.language': 'en' })
  manager.send('review', 'first', '修改代码', store.directory)
  await until(() => manager.get('review').messages.length === 3)
  const pending = manager.get('review')
  const [, development, review] = pending.messages
  assert.equal(development.text, '需要查看差异吗？')
  assert.equal(development.kind, 'question')
  assert.equal(pending.activeAssistantId, review.id)
  assert.equal(review.liveText?.trim(), 'I’ll review the changes now.')
  finish()
  await until(() => manager.get('review').status === 'ready')
  assert.deepEqual(manager.get('review').messages.slice(1).map(m => [m.id, m.text]),
    [[development.id, '需要查看差异吗？'], [review.id, '审查完成。']])
})

test('resuming a paused auto-review repeatedly only reviews once per task', async t => {
  const enabled: boolean[] = []
  const { manager, store } = fixture(t, async () => ({ kind: 'direct', agent: 'pi', input: '修改代码', text: '' }),
    async (_agent, _input, _cwd, signal, progress) => {
      enabled.push(!!progress.autoReview)
      if (progress.autoReview) progress.onReviewStart?.('开发完成')
      if (enabled.length <= 2) await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
      return '审查完成'
    })
  store.saveClientPreferences({ 'alpha.manager.autoReview': 'true' })
  manager.send('review', 'first', '修改代码', store.directory)
  for (const count of [1, 2]) {
    await until(() => enabled.length === count)
    manager.pause('review')
    manager.resume('review')
  }
  await until(() => manager.get('review').status === 'ready')
  manager.send('review', 'next', '另一项修改', store.directory)
  await until(() => manager.get('review').status === 'ready')
  assert.deepEqual(enabled, [true, false, false, true])
})

test('switching workflows while a review is paused enables review for the new workflow', async t => {
  const enabled: boolean[] = []
  const { manager, store } = fixture(t, async () => ({ kind: 'direct', agent: 'pi', input: '修改代码', text: '' }),
    async (_agent, _input, _cwd, signal, progress) => {
      enabled.push(!!progress.autoReview)
      if (enabled.length === 1) {
        progress.onReviewStart?.('开发完成')
        await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
      }
      return '完成'
    })
  const next = store.create(workflow)
  store.saveClientPreferences({ 'alpha.manager.autoReview': 'true' })
  manager.send('review', 'first', '修改代码', store.directory)
  await until(() => enabled.length === 1)
  manager.pause('review')
  manager.send('review', 'second', '处理另一项任务', store.directory, next.id)
  await until(() => manager.get('review').status === 'ready')
  assert.deepEqual(enabled, [true, true])
})

test('planning and direct tool events share one live assistant message and survive completion', async t => {
  let finish!: () => void
  const paused = new Promise<void>(resolve => { finish = resolve })
  const { manager, store } = fixture(t, async ({ onActivity }) => {
    onActivity?.('正在分析任务')
    onActivity?.('正在分析任务', '临时')
    onActivity?.('正在分析任务', '临时摘要')
    onActivity?.('正在读取工作区目录')
    return { kind: 'direct', agent: 'pi', input: '读取草稿', text: '检查草稿' }
  }, async (_agent, _input, _cwd, _signal, progress) => {
    assert.equal(progress.chatId, 'progress')
    progress?.onText?.('检查草稿。')
    progress?.onActivity?.('正在读取 draft.txt')
    progress?.onActivity?.('正在读取 draft.txt')
    await paused
    progress?.onActivity?.('读取 draft.txt（已完成）')
    progress?.onText?.('草稿完整。')
    return '草稿完整。'
  })
  manager.send('progress', 'first', '读取草稿')
  await until(() => manager.get('progress').messages.at(-1)?.liveText === '检查草稿。')
  const pending = manager.get('progress')
  assert.equal(pending.status, 'pending')
  const assistant = pending.messages[1]
  assert.equal(pending.activeAssistantId, assistant.id)
  assert.equal(assistant.text, '', 'the planner description is not the direct answer')
  assert.deepEqual(assistant.activities?.map(({ message, textOffset }) => [message, textOffset]),
    [['正在分析任务', 0], ['正在读取工作区目录', 0], ['正在读取 draft.txt', '检查草稿。'.length]])
  assert.equal(manager.snapshot('progress').messages[1].activities?.[0].summary, '临时摘要')
  assert.doesNotMatch(JSON.stringify(pending), /临时/)
  assert.deepEqual(manager.send('progress', 'first', '读取草稿'), pending)
  finish()
  await until(() => manager.get('progress').status === 'ready')
  const saved = store.chat('progress')!
  assert.doesNotMatch(JSON.stringify(manager.snapshot('progress')), /临时/)
  assert.equal(saved.messages.length, 2)
  assert.equal(saved.activeAssistantId, undefined)
  assert.equal(saved.messages[1].id, assistant.id)
  assert.equal(saved.messages[1].text, '草稿完整。')
  assert.equal(saved.messages[1].activities?.at(-1)?.message, '读取 draft.txt（已完成）')
})

test('a helper wakes the snapshot poll before first output and stays on its original reply after pause/resume', async t => {
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  let calls = 0
  const { manager, store } = fixture(t, async () => ++calls > 1 ? reply : { kind: 'direct', agent: 'pi', input: '检查资料', text: '' }, async (_agent, _input, _cwd, signal, { onSubagent }) => {
    let report!: Promise<string>
    await gate
    const tool = spawnSubagent('scope', signal, onSubagent!, async (_task, child, _activity, _text, id) => {
      const live = liveManager.getStore()!
      const snapshot = describeContext({ messages: [{ role: 'user', content: 'child request', timestamp: 0 }] },
        'fixture', 16000, '', '', { chatId: live.chatId, redact: value => value })
      live.onContext!(snapshot, true, id)
      await new Promise<void>(resolve => child.addEventListener('abort', () => resolve(), { once: true }))
      return 'late'
    }, value => value, result => { report = result })
    await tool.execute('call', { task: '检查资料' })
    await report
    return '完成'
  })
  manager.send('helpers', 'first', '检查资料')
  const cursor = manager.progressCursor('helpers')!
  const pending = manager.waitForProgress('helpers', cursor, new AbortController().signal)
  release()
  await pending
  const owner = store.chat('helpers')!.messages[1]
  const [record] = owner.subagents!
  assert.equal(record.status, 'running')
  assert.equal(record.liveText, undefined)
  assert.equal(owner.contextWindow, undefined)
  assert.equal(record.contextWindow?.requests, 1)
  assert.deepEqual(store.contextItemText('helpers', record.contextWindow!.latest.detailId!, 'chat', '第 1 轮'), ['用户\nchild request'])
  assert.equal(owner.id, manager.get('helpers').activeAssistantId)
  assert.equal(manager.pause('helpers').messages[1].subagents![0].status, 'cancelled')
  manager.resume('helpers')
  await until(() => manager.get('helpers').status === 'ready')
  const history = store.chat('helpers')!.messages
  assert.equal(history[1].id, owner.id)
  assert.equal(history[1].subagents![0].subagentId, record.subagentId)
  assert.equal(history[1].subagents![0].output, undefined)
  assert.equal(history.at(-1)?.subagents, undefined)

  // A user request may have the same UUID as a helper on an earlier reply.
  const detailId = record.contextWindow!.latest.detailId!
  manager.send('helpers', record.subagentId, '继续')
  await until(() => manager.get('helpers').status === 'ready')
  manager.edit('helpers', record.subagentId, 'edited-later', '修改后续消息')
  await until(() => manager.get('helpers').status === 'ready')
  assert.deepEqual(store.contextItemText('helpers', detailId, 'chat', '第 1 轮'), ['用户\nchild request'])
  manager.edit('helpers', 'first', 'edited-first', '替换原任务')
  await until(() => manager.get('helpers').status === 'ready')
  assert.equal(store.contextItemText('helpers', detailId, 'chat', '第 1 轮'), undefined)
  assert.equal(manager.contextItemText('helpers', detailId, 'chat', '第 1 轮'), undefined)
})

test('messaging a selected workflow from pause leaves its instruction for explicit resume', async t => {
  let attempts = 0
  const { store, runner, manager } = fixture(t, async request => {
    if (request.messages.at(-1)?.id === 'start') return { kind: 'reuse', workflow: request.workflows![0], input: '', text: '开始' }
    const [run] = store.runs()
    const [target] = runner.notificationTargets([run.id])
    assert.equal(target.status, 'paused')
    await runner.notify([run.id], target.address, '核对日期', request.messages.at(-1)!.id)
    return reply
  }, undefined, async ({ prompt, signal }) => {
    if (++attempts === 1) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
    else assert.match(prompt, /核对日期/)
    return '完成'
  })
  const saved = store.create(workflow)
  manager.send('held', 'start', '执行', '', saved.id)
  await until(() => attempts === 1)
  manager.pause('held')
  manager.send('held', 'note', '告诉整理 subagent 核对日期', '', saved.id)
  await until(() => manager.get('held').status === 'paused')
  assert.equal(attempts, 1)
  manager.resume('held')
  await until(() => store.runs()[0].status === 'succeeded')
  assert.equal(attempts, 2)
})

test('editing a relay retracts only the undelivered suffix, even during node setup', async t => {
  let releaseFirst!: () => void, readSecond!: () => void
  const first = new Promise<void>(resolve => { releaseFirst = resolve })
  const setup = new Promise<void>(resolve => { readSecond = resolve })
  let secondStarted = false, delivered = ''
  const { manager, store, runner } = fixture(t, async request => {
    const last = request.messages.findLast(item => item.role === 'user')!
    if (last.id === 'launch') return { kind: 'reuse', workflow: request.workflows![0], text: '开始', input: '' }
    if (last.id !== 'replacement') {
      const { runner: owner, messageId } = liveManager.getStore()!.coordination!
      const target = owner.notificationTargets([store.runs()[0].id]).find(node => node.subagentId === 'review')!
      await owner.notify([target.runId], target.address, last.text, messageId())
    }
    return reply
  }, undefined, async request => {
    if (request.handoff!.metadata!.subagentId === 'node') { await first; return '完成' }
    secondStarted = true
    await setup
    delivered = request.prompt
    return '完成'
  })
  const saved = store.create({ ...workflow, subagents: [...workflow.subagents, { ...workflow.subagents[0], id: 'review' }],
    edges: [{ id: 'next', source: 'node', target: 'review', condition: 'success' }] })
  const send = async (id: string, text: string) => {
    manager.send('withdraw', id, text, '', saved.id)
    await until(() => manager.get('withdraw').status === 'ready')
  }
  try {
    await send('launch', '运行')
    await send('keep', '核对标题')
    await send('edit', '生成英文版')
    await send('suffix', '核对标题')
    const [run] = store.runs()
    assert.deepEqual(run.subagents[1].pendingInstructions?.map(note => note.messageId), ['keep', 'edit', 'suffix'])
    releaseFirst()
    await until(() => secondStarted)
    const db = new DatabaseSync(join(store.directory, 'chats.sqlite'))
    try {
      db.exec("CREATE TRIGGER reject_edit BEFORE UPDATE ON manager_chats BEGIN SELECT RAISE(ABORT, 'test rollback'); END")
      assert.throws(() => manager.edit('withdraw', 'edit', 'replacement', '撤回'), /test rollback/)
      assert.equal(runner.snapshot(run.id).subagents[1].pendingInstructions?.length, 3)
      assert.equal(store.run(run.id).subagents[1].pendingInstructions?.length, 3)
    } finally { db.exec('DROP TRIGGER IF EXISTS reject_edit'); db.close() }
    manager.edit('withdraw', 'edit', 'replacement', '撤回')
    await until(() => manager.get('withdraw').status === 'ready')
    assert.deepEqual(store.run(run.id).subagents[1].pendingInstructions, [{ messageId: 'keep', text: '核对标题' }])
    readSecond()
    await until(() => !!runner.snapshot(run.id).finishedAt)
    assert.equal(delivered.split('核对标题').length - 1, 1)
    assert.doesNotMatch(delivered, /生成英文版/)
  } finally { releaseFirst(); readSecond() }
})

test('a new run has independent pause and resume controls while an older run is held', async t => {
  const releases = new Map<string, () => void>()
  const { manager, store, runner } = fixture(t, async request => ({
    kind: 'reuse', workflow: request.workflows![0], input: '', text: '已启动',
  }), undefined, async ({ handoff, signal }) => {
    await new Promise<void>(resolve => {
      releases.set(handoff!.metadata!.runId, resolve)
      signal.addEventListener('abort', () => resolve(), { once: true })
    })
    return '完成'
  })
  const saved = store.create(workflow)
  manager.send('mixed', 'first', '运行', '', saved.id)
  await until(() => releases.size === 1)
  const [first] = releases.keys()
  manager.pause('mixed')
  manager.send('mixed', 'second', '另开一轮', '', saved.id)
  await until(() => releases.size === 2)
  const second = [...releases.keys()][1]
  assert.equal(manager.get('mixed').status, 'ready')
  assert.equal(manager.list()[0].status, 'ready')
  assert.throws(() => manager.controlWorkflow('mixed', 'unrelated', 'resume'), /当前对话/)
  manager.resume('mixed') // A stale conversation-level action must not wake the old run.
  assert.equal(runner.snapshot(first).status, 'paused')
  assert.equal(manager.controlWorkflow('mixed', second, 'pause').status, 'paused')
  assert.equal(manager.controlWorkflow('mixed', second, 'resume').status, 'ready')
  await until(() => runner.snapshot(second).subagents[0].attempt === 2)
  assert.equal(runner.snapshot(first).status, 'paused')
  releases.get(second)!()
  await until(() => !!runner.snapshot(second).finishedAt)
  assert.equal(manager.get('mixed').status, 'paused')
  assert.equal(manager.list()[0].status, 'paused')
  manager.controlWorkflow('mixed', first, 'resume')
  await until(() => runner.snapshot(first).subagents[0].attempt === 2)
  releases.get(first)!()
  await until(() => !!runner.snapshot(first).finishedAt)
  assert.equal(manager.get('mixed').status, 'ready')
})

test('planner progress and a completed reply stay anchored when a follow-up is already visible', async t => {
  let resume!: () => void
  const gate = new Promise<void>(resolve => { resume = resolve })
  const { manager } = fixture(t, async ({ messages, onActivity }) => {
    if (messages.at(-1)?.id === 'second') return { kind: 'reply', text: '补充回复' }
    onActivity?.('正在请求模型')
    await gate
    onActivity?.('已检查目录')
    return reply
  })
  manager.send('ordered', 'first', '原任务')
  await until(() => !!manager.get('ordered').activeAssistantId)
  const pending = manager.send('ordered', 'second', '补充')
  const initialReply = pending.activeAssistantId
  assert.equal(pending.messages[1].id, initialReply)
  assert.equal(pending.messages[2].id, 'second')
  resume()
  await until(() => manager.get('ordered').status === 'ready')
  const { messages } = manager.get('ordered')
  assert.deepEqual(messages.map(message => message.text), ['原任务', '回答', '补充', '补充回复'])
  assert.equal(messages[1].id, initialReply)
  assert.equal(messages[1].activities?.at(-1)?.message, '已检查目录')
})

test('manager questions survive reload and the answer continues the original request', async t => {
  const question = { kind: 'question', text: '需要导出哪种格式？' } as const
  const requests: Parameters<typeof planTurn>[0][] = []
  const { manager, store, executions } = fixture(t, async request => {
    requests.push(request)
    return requests.length === 1 ? question : { ...launch, input: '将材料导出为 CSV' }
  })
  manager.send('clarify', 'first', '请帮我导出材料')
  await until(() => manager.get('clarify').status === 'ready')
  const asked = manager.get('clarify')
  assert.equal(asked.messages.at(-1)?.kind, 'question')
  assert.equal(asked.messages.at(-1)?.text, question.text)
  assert.deepEqual(manager.send('clarify', 'first', '请帮我导出材料'), asked)
  assert.deepEqual(store.runs(), [])
  assert.deepEqual(store.workflows(), [])

  manager.send('clarify', 'answer', 'CSV')
  await until(() => store.runs()[0]?.status === 'succeeded')
  assert.deepEqual(requests[1].messages.map(message => message.text), ['请帮我导出材料', question.text, 'CSV'])
  assert.equal(requests[1].messages[1].kind, 'question')
  assert.equal(store.runs()[0].input, '将材料导出为 CSV')
  assert.equal(executions(), 1)
})

test('follow-up planning receives only the conversation’s linked runs and full message history', async t => {
  const requests: Parameters<typeof planTurn>[0][] = []
  const { manager, store, runner } = fixture(t, async request => {
    requests.push(request)
    return requests.length === 1 ? launch : reply
  })
  const unrelated = runner.start({ ...workflow, id: 'elsewhere' }, 'unrelated')
  manager.send('one', 'a', '请整理')
  await until(() => manager.get('one').status === 'ready' && store.runs().every(run => run.status === 'succeeded'))
  const expectedId = manager.get('one').messages[1].runId
  manager.send('one', 'b', '结果如何')
  await until(() => manager.get('one').status === 'ready')
  assert.deepEqual(requests[1].messages.map(m => m.text), ['请整理', '开始整理', '结果如何'])
  assert.deepEqual(requests[1].runs.map(r => r.id), [expectedId])
  assert.notEqual(expectedId, unrelated.id)
  assert.equal(requests[1].runs[0].subagents[0].output, '整理结果')
  manager.send('two', 'c', '新对话')
  await until(() => manager.get('two').status === 'ready')
  assert.deepEqual(requests[2].runs, [])
  assert.deepEqual(manager.list().map(s => s.id), ['two', 'one'])
  assert.equal(store.runs().length, 2)
})

test('the manager can reuse a selected or matched workflow in place and discuss its results', async t => {
  const requests: Parameters<typeof planTurn>[0][] = []
  const { manager, store } = fixture(t, async request => {
    requests.push(request)
    if (request.messages.at(-1)?.text === '概括结果') return reply
    return { kind: 'reuse', workflow: request.workflows![0],
      input: '整理资料', text: '开始整理' }
  })
  const project = realpathSync.native(mkdtempSync(join(store.directory, 'project-')))
  const other = realpathSync.native(mkdtempSync(join(store.directory, 'other-')))
  const saved = store.create(workflow, project)
  const otherFlow = store.create({ ...workflow, id: 'different' })
  assert.throws(() => manager.send('selected', 'unknown', '整理资料', undefined, 'deleted'), /工作流不存在/)
  assert.equal(store.chat('selected'), undefined)

  manager.send('selected', 'first', '整理资料', project, saved.id)
  await until(() => store.runs()[0]?.status === 'succeeded')
  const first = manager.get('selected')
  assert.equal(first.messages[0].workflowId, saved.id)
  const run = store.run(first.messages[1].runId!)
  assert.equal(run.workflowId, saved.id)
  assert.equal(run.input, '整理资料')
  assert.equal(run.directory, project)
  assert.equal(run.subagents[0].agent, 'pi')
  assert.equal(run.subagents[0].output, '整理结果')
  assert.deepEqual(manager.send('selected', 'first', '整理资料', project, saved.id), first)
  assert.throws(() => manager.send('selected', 'first', '整理资料', project, 'different'), /工作流选择/)
  assert.throws(() => manager.send('selected', 'first', '整理资料'), /工作流选择/)
  assert.equal(store.runs().length, 1)
  assert.equal(requests[0].selectedWorkflowId, saved.id)
  assert.deepEqual(requests[0].workflows, [saved])

  manager.send('selected', 'second', '另一个项目', other)
  await until(() => store.runs().length === 2 && store.runs().every(item => item.status === 'succeeded'))
  assert.equal(store.runs()[0].directory, other)
  assert.equal(store.runs()[0].workflowId, otherFlow.id)
  assert.equal(requests[1].selectedWorkflowId, undefined)
  assert.deepEqual(requests[1].workflows, [otherFlow])
  assert.deepEqual(store.workflows().sort((a,b) => a.id.localeCompare(b.id)), [otherFlow, saved])
  assert.throws(() => manager.send('selected', 'third', '概括结果', other, saved.id), /当前工作区/)
  manager.send('selected', 'third', '概括结果', other, otherFlow.id)
  await until(() => manager.get('selected').status === 'ready')
  assert.equal(manager.get('selected').messages.at(-1)?.text, reply.text)
  assert.equal(store.runs().length, 2)
  assert.deepEqual(requests[2].runs.map(item => item.id), [run.id, store.runs()[0].id])
  store.delete(saved.id)
  assert.equal(manager.send('selected', 'first', '整理资料', project, saved.id).messages.length, 6)
})

test('coordination exposes live subagents across matching runs, including when a newer run has finished', async t => {
  const { store } = fixture(t, async () => reply)
  const first = store.create(workflow)
  const other = store.create({ ...workflow, id: 'second-flow' })
  const active = new Set<string>()
  let release!: () => void
  const hold = new Promise<void>(resolve => { release = resolve })
  const runner = new Runner(store, async ({ handoff, signal }) => {
    const { runId, subagentId } = handoff!.metadata!
    if (store.run(runId).input === '立即完成') return '完成'
    const child = registerChild(runId, subagentId, '整理', signal)
    active.add(runId)
    try { await hold; return '完成' }
    finally { child.close() }
  })
  let targets: { runId: string; subagentId: string; agent_id: string }[] = []
  const manager = new Manager(store, runner, async request => {
    const input = request.messages.at(-1)!.text
    if (input !== '汇报进度') return { kind: 'reuse', workflow: request.workflows![0], input, text: '启动' }
    const [tool] = notificationTools(liveManager.getStore()?.notificationRunIds)
    targets = tool ? JSON.parse(tool.description.split('可选目标 ')[1]) : []
    return reply
  }, discover)
  async function launch(chat: string, request: string, flow: Workflow, input: string) {
    manager.send(chat, request, input, '', flow.id)
    await until(() => manager.get(chat).status === 'ready')
    const id = manager.get(chat).messages.at(-1)!.runId!
    await until(() => active.has(id) || store.run(id).status === 'succeeded')
    return id
  }
  try {
    const older = await launch('flows', 'one', first, '等待')
    const newer = await launch('flows', 'two', first, '等待')
    await launch('flows', 'three', first, '立即完成')
    const unrelated = await launch('flows', 'four', other, '等待')
    await launch('another-chat', 'five', first, '等待')
    manager.send('flows', 'selected', '汇报进度', '', first.id)
    await until(() => manager.get('flows').status === 'ready')
    assert.deepEqual(targets.map(target => target.runId).sort(), [older, newer].sort())
    assert.ok(targets.every(target => target.subagentId === 'node'))
    assert.notEqual(targets[0].agent_id, targets[1].agent_id)
    manager.send('flows', 'all', '汇报进度')
    await until(() => manager.get('flows').status === 'ready')
    assert.deepEqual(targets.map(target => target.runId).sort(), [older, newer, unrelated].sort())
    assert.equal(store.runs().length, 5)
  } finally {
    release()
    await until(() => store.runs().every(run => !!run.finishedAt))
    await manager.shutdown()
  }
})

test('minimal mode skips the saved workflow catalog for this turn and its retries', async t => {
  const requests: Parameters<typeof planTurn>[0][] = []
  const { manager, store } = fixture(t, async request => { requests.push(request); return reply })
  const saved = store.create(workflow)
  assert.throws(() => manager.send('chat', 'bad', '继续', '', saved.id, true), /不能同时选择/)
  assert.throws(() => manager.send('chat', 'bad', '继续', '', undefined, 'false'), /布尔值/)
  manager.send('chat', 'first', '继续', '', undefined, true)
  await until(() => manager.get('chat').status === 'ready')
  assert.equal(manager.get('chat').messages[0].minimalMode, true)
  assert.equal(requests.length, 0)
  assert.match(manager.get('chat').messages.at(-1)!.text, /供应商/)
  assert.equal(manager.send('chat', 'first', '继续', '', undefined, true).status, 'ready')
  assert.throws(() => manager.send('chat', 'first', '继续'), /工作流选择/)
  manager.send('chat', 'second', '继续')
  await until(() => manager.get('chat').status === 'ready')
  assert.deepEqual(requests[0].workflows, [saved])
  assert.equal(requests.length, 1)
})

test('save and launch reject retired execution engines', () => {
  for (const agent of ['codex', 'claude', 'a2a']) {
    const subagents = [{ ...workflow.subagents[0], agent }]
    assert.throws(() => parseWorkflow({ ...workflow, subagents }), /不支持的执行 Agent/)
    assert.throws(() => validateForRun({ ...workflow, subagents } as Workflow), /不支持的执行 Agent/)
  }
})

test('a manager chat remembers its workspace and launches workflows in the directory selected for that turn', async t => {
  const requests: Parameters<typeof planTurn>[0][] = []
  const { manager, store } = fixture(t, async request => {
    requests.push(request)
    return requests.length === 1 ? launch : requests.length === 2 ? { ...launch, kind: 'reuse', workflow: request.workflows![0] } : reply
  })
  const project = realpathSync.native(mkdtempSync(join(store.directory, 'project-')))
  const another = realpathSync.native(mkdtempSync(join(store.directory, 'another-')))
  const pending = manager.send('one', 'a', '请整理', project)
  assert.equal(pending.workspacePath, project)
  assert.throws(() => manager.setWorkspace('one', another), /本轮结束/)
  assert.throws(() => manager.send('one', 'a', '请整理', another), /另一个工作区/)
  await until(() => manager.get('one').status === 'ready' && store.runs()[0]?.status === 'succeeded')
  assert.equal(requests[0].workspacePath, project)
  manager.decideWorkflowSave('one', store.runs()[0].id, true)
  assert.equal(store.workflow(workflow.id).workspacePath, undefined)
  assert.equal(store.runs()[0].directory, project)

  assert.throws(() => manager.setWorkspace('one', join(project, 'missing')))
  assert.equal(manager.get('one').workspacePath, project)
  manager.setWorkspace('one', another)
  assert.equal(store.chat('one')!.workspacePath, another)
  manager.send('one', 'b', '继续')
  await until(() => manager.get('one').status === 'ready')
  assert.equal(store.runs()[0].directory, another)
  assert.equal(store.runs()[0].workflowId, workflow.id)
  assert.equal(requests[1].workspacePath, another)
  assert.equal(requests[1].messages[0].workspacePath, project)
  assert.equal(requests[1].messages.at(-1)?.workspacePath, another)
  assert.equal(store.workflow(workflow.id).workspacePath, undefined)

  manager.setWorkspace('one', '')
  manager.send('one', 'c', '使用默认工作区')
  await until(() => manager.get('one').status === 'ready')
  assert.equal(requests[2].workspacePath, undefined)
})

test('manager and workflow exchange relative files in the default chat workspace', async t => {
  const { manager, store, runner } = fixture(t, async ({ execution, messages, workflows }) => {
    if (messages.at(-1)?.text === '读取产物') {
      return { kind: 'reply', text: await readFile(join(execution.cwd, 'result.txt'), 'utf8') }
    }
    await writeFile(join(execution.cwd, 'handoff.txt'), 'subagent 材料')
    return { kind: 'reuse', workflow: workflows![0], input: 'handoff.txt', text: '开始整理' }
  }, undefined, async ({ cwd, prompt }) => {
    if (prompt.includes('独立运行')) return '完成'
    const input = await readFile(join(cwd, 'handoff.txt'), 'utf8')
    await writeFile(join(cwd, 'result.txt'), '整理完成：' + input)
    return 'result.txt'
  })
  const saved = store.create(workflow)
  manager.send('handoff', 'start', '整理材料', '', saved.id)
  await until(() => !!store.runs()[0]?.finishedAt)
  const run = store.runs()[0]
  assert.equal(run.status, 'succeeded', run.subagents[0].error)
  assert.equal(dirname(run.directory!), join(realpathSync.native(store.directory), 'manager-workspaces'))
  manager.send('handoff', 'followup', '读取产物', '', saved.id)
  await until(() => manager.get('handoff').status === 'ready')
  assert.equal(manager.get('handoff').messages.at(-1)?.text, '整理完成：subagent 材料')

  const standalone = runner.start(saved, '独立运行')
  await until(() => !!runner.snapshot(standalone.id).finishedAt)
  assert.equal(standalone.directory, join(store.directory, 'runs', standalone.id))
  assert.equal(runner.snapshot(standalone.id).status, 'succeeded')
})

test('assistant write failure rolls back workflow creation and run, and a fresh request can recover', async t => {
  const { manager, store, executions } = fixture(t, async () => ({ ...launch, projectDependency: 'scripts/release.ts' }))
  const project = realpathSync.native(mkdtempSync(join(store.directory, 'release-')))
  const db = new DatabaseSync(join(store.directory, 'chats.sqlite'))
  try {
    db.exec(`CREATE TRIGGER reject_manager_reply BEFORE UPDATE ON manager_chats WHEN NEW.status = 'ready'
      BEGIN SELECT RAISE(ABORT, 'private database diagnostic'); END`)
    manager.send('one', 'bad', '请整理', project)
    await until(() => manager.get('one').status === 'error')
    assert.equal(manager.get('one').messages.length, 1)
    assert.doesNotMatch(manager.get('one').error!, /private database diagnostic/)
    assert.deepEqual(store.workflows(), [])
    assert.deepEqual(store.runs(), [])
    assert.equal(executions(), 0)
    db.exec('DROP TRIGGER reject_manager_reply')
    manager.send('one', 'retry', '重试')
    await until(() => manager.get('one').status === 'ready' && store.runs()[0]?.status === 'succeeded')
    assert.equal(executions(), 1)
    assert.equal(manager.get('one').error, undefined)
    assert.deepEqual(store.workflows(), [])
    manager.decideWorkflowSave('one', store.runs()[0].id, true)
    assert.equal(store.workflow(workflow.id).workspacePath, project)
  } finally {
    db.close()
  }
})

test('shutdown and crash recovery preserve pending user messages and ignore late planner completions', async t => {
  let finish!: (value: PlannerDecision) => void
  const decision = new Promise<PlannerDecision>(resolve => { finish = resolve })
  const { manager, runner, store, executions } = fixture(t, async () => decision)
  const pending = manager.send('one', 'request-1', '规划任务')
  await wait(5)
  manager.shutdown()
  finish(launch)
  await wait(5)
  assert.equal(manager.get('one').status, 'error')
  assert.equal(executions(), 0)
  assert.deepEqual(store.runs(), [])

  // Recreate the state of a process killed between accepting a request and producing its reply.
  store.saveChat(pending)
  const dead = spawnSync(process.execPath, ['-e', ''], { windowsHide: true })
  assert.equal(dead.status, 0)
  const db = new DatabaseSync(join(store.directory, 'chats.sqlite'))
  db.prepare('UPDATE manager_chats SET owner = ? WHERE id = ?').run(dead.pid, 'one')
  db.close()
  const recovered = new Store(store.directory, [])
  const restored = new Manager(recovered, runner, async () => reply, discover)
  try {
    assert.equal(restored.get('one').status, 'error')
    assert.deepEqual(restored.get('one').messages, pending.messages)
    assert.equal(restored.send('one', 'request-1', '规划任务').status, 'error')
    restored.send('one', 'request-2', '重试规划')
    await until(() => restored.get('one').status === 'ready')
  } finally {
    restored.shutdown()
    recovered.close()
  }
})

test('editing a middle message replaces the durable suffix and supersedes in-flight work', async t => {
  const requests: Parameters<typeof planTurn>[0][] = []
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const planner: typeof planTurn = async request => {
    requests.push(request)
    const last = request.messages.at(-1)!
    if (last.id === 'old-tail') {
      request.saveMemory?.({ throughId: 'middle', text: '旧摘要' })
      request.onActivity?.('旧任务执行中')
      await gate
      request.onActivity?.('迟到的更新')
      return launch
    }
    return { kind: 'reply', text: '回复 ' + last.text }
  }
  const { manager, store, runner } = fixture(t, planner)
  const chat = 'edit-history'
  for (const [id, text] of [['first', '保留'], ['middle', '旧要求']]) {
    manager.send(chat, id, text)
    await until(() => manager.get(chat).status === 'ready')
  }
  manager.send(chat, 'old-tail', '旧追问')
  await until(() => !!manager.get(chat).activeAssistantId)
  manager.send(chat, 'steer', '排队的追问')
  const before = manager.get(chat)
  assert.throws(() => manager.edit(chat, 'middle', 'bad', '   '))
  assert.deepEqual(manager.get(chat), before)
  const edited = manager.edit(chat, 'middle', 'revision', ' 新要求 ')
  assert.equal(requests[2].signal.aborted, true)
  assert.deepEqual(edited.messages.slice(0, 2), before.messages.slice(0, 2))
  assert.equal(edited.memory, undefined)
  manager.edit(chat, 'middle', 'revision', '新要求')
  release()
  await until(() => manager.get(chat).status === 'ready')
  assert.deepEqual(store.runs(), [])
  assert.equal(requests.length, 4)
  assert.equal(requests[3].memory, undefined)
  assert.deepEqual(requests[3].messages.map(item => item.text), ['保留', '回复 保留', '新要求'])
  const reopened = new Store(store.directory, [])
  const restored = new Manager(reopened, runner, planner, discover)
  try {
    const history = ['保留', '回复 保留', '新要求', '回复 新要求']
    assert.deepEqual(restored.get(chat).messages.map(item => item.text), history)
    restored.send(chat, 'continue', '接着说')
    await until(() => restored.get(chat).status === 'ready')
    assert.deepEqual(requests.at(-1)!.messages.map(item => item.text), [...history, '接着说'])
  } finally { await restored.shutdown(); reopened.close() }
})

test('editing a message applies the chosen workflow and can return to normal chat', async t => {
  const planned: (string | undefined)[] = []
  const { manager, store } = fixture(t, async request => {
    planned.push(request.selectedWorkflowId)
    return reply
  })
  const project = realpathSync.native(mkdtempSync(join(store.directory, 'project-')))
  const saved = store.create(workflow, project)
  const other = realpathSync.native(mkdtempSync(join(store.directory, 'other-')))
  const foreign = store.create({ ...workflow, id: 'foreign' }, other)
  const chat = 'edit-choice'
  const ready = () => until(() => manager.get(chat).status === 'ready')
  manager.send(chat, 'original', '原消息', project, undefined, true)
  await ready()
  manager.setWorkspace(chat, other)
  const before = manager.get(chat)
  assert.throws(() => manager.edit(chat, 'original', 'edit', '新消息', foreign.id), /当前工作区/)
  assert.deepEqual(manager.get(chat), before)
  assert.throws(() => manager.edit(chat, 'original', 'edit', '新消息', 'missing'), /工作流不存在/)
  manager.edit(chat, 'original', 'edit', '新消息', saved.id)
  await ready()
  assert.equal(manager.get(chat).workspacePath, project)
  assert.deepEqual(manager.edit(chat, 'original', 'edit', '新消息', saved.id), manager.get(chat))
  assert.equal(manager.get(chat).messages[0].workflowId, saved.id)
  assert.ok(!manager.get(chat).messages[0].minimalMode)
  assert.throws(() => manager.edit(chat, 'original', 'edit', '新消息', null), /另一种工作流/)
  manager.edit(chat, 'edit', 'keep', '/example 继续')
  await ready()
  assert.deepEqual(planned, [saved.id, saved.id])
  manager.edit(chat, 'keep', 'remove', '普通消息', null)
  await ready()
  assert.equal(manager.get(chat).messages[0].workflowId, undefined)
  assert.equal(manager.get(chat).messages[0].minimalMode, true)
})

test('editing a message stops the workflow it launched and keeps earlier runs', async t => {
  const { manager, runner } = fixture(t,
    async ({ messages, runs }) => {
      if (messages.at(-1)?.id !== 'revised') return launch
      assert.equal(runs.length, 1)
      return reply
    }, undefined, ({ signal }) => new Promise(resolve => {
      signal.addEventListener('abort', () => resolve('旧任务已停止'), { once: true })
    }))
  async function start(id: string) {
    manager.send('edit-runs', id, id)
    await until(() => manager.get('edit-runs').status === 'ready')
    const runId = manager.get('edit-runs').messages.at(-1)!.runId!
    assert.equal(runner.snapshot(runId).status, 'running')
    return runId
  }
  const kept = await start('first')
  const discarded = await start('second')
  manager.edit('edit-runs', 'second', 'revised', '改为仅讨论')
  await until(() => manager.get('edit-runs').status === 'ready')
  assert.equal(runner.snapshot(discarded).status, 'cancelled')
  assert.equal(runner.snapshot(kept).status, 'running')
})

test('a saved conversation summary survives the next send and is specific to its chat', async t => {
  const { manager, store } = fixture(t, async request => {
    if (request.messages.length === 1) request.saveMemory?.({ text: '旧约束', throughId: request.messages[0].id })
    else assert.equal(request.memory?.text, '旧约束')
    return reply
  })
  manager.send('memory-chat', 'first', '第一条')
  await until(() => manager.get('memory-chat').status === 'ready')
  assert.equal(store.chat('memory-chat')?.memory?.throughId, 'first')
  manager.send('memory-chat', 'second', '接着做')
  await until(() => manager.get('memory-chat').status === 'ready')
  assert.equal(store.chat('memory-chat')?.memory?.throughId, 'first')
})

test('saving a definition commits the reply and project workflow together without starting any subagents', async t => {
  const { manager, store, executions } = fixture(t, async () => ({ kind: 'save', public: false, workflow, text: '已创建' }))
  const project = realpathSync.native(mkdtempSync(join(store.directory, 'checkout-')))
  manager.send('chat', 'save', '只创建流程，不要运行', project)
  await until(() => manager.get('chat').status === 'ready')
  const message = manager.get('chat').messages.at(-1)!
  assert.equal(message.workflowSave, 'saved')
  assert.equal(message.workflowId, workflow.id)
  assert.equal(message.runId, undefined)
  assert.equal(executions(), 0)
  assert.deepEqual(store.runs(), [])
  assert.equal(store.workflow(workflow.id).workspacePath, project)
  assert.deepEqual(store.workflows(''), [])
  assert.equal(manager.send('chat', 'save', '只创建流程，不要运行', project).messages.length, 2)
  const other = new Store(join(store.directory, 'other-installation'), [])
  try {
    other.discoverProject(project)
    assert.deepEqual(other.workflows(project), store.workflows(project))
  } finally { other.close() }
})


test('each conversation persists its own provider, model and reasoning effort across sends and edits', async t => {
  const first: ManagerChoice = { agent: 'pi', source: 'codex', model: 'first', reasoningEffort: 'high' }
  const second: ManagerChoice = { agent: 'pi', source: 'claude', model: 'second', reasoningEffort: 'low' }
  const seen: { live?: ManagerChoice; context?: ManagerChoice }[] = []
  const { manager, store } = fixture(t, async () => {
    seen.push({ live: liveManager.getStore()?.choice, context: managerTurnChoice.getStore() })
    return reply
  })
  managerTurnChoice.run(first, () => manager.send('model-a', 'a-1', 'A'))
  managerTurnChoice.run(second, () => manager.send('model-b', 'b-1', 'B'))
  await until(() => manager.get('model-a').status === 'ready' && manager.get('model-b').status === 'ready')
  assert.deepEqual(manager.get('model-a').modelChoice, first)
  assert.deepEqual(manager.get('model-b').modelChoice, second)
  assert.throws(() => manager.send('model-a', 'stale-path', '提交', tmpdir(), undefined, false, false, undefined, true, true), /工作区已变化/)
  managerTurnChoice.run(second, () => manager.send('model-a', 'git-turn', '提交', undefined, undefined, false, false, undefined, true, true))
  await until(() => manager.get('model-a').status === 'ready')
  const low = { ...first, reasoningEffort: 'low' }
  assert.deepEqual(seen.at(-1), { live: low, context: low })
  assert.deepEqual(manager.get('model-a').modelChoice, first)
  assert.deepEqual(manager.get('model-a').messages.find(message => message.id === 'git-turn')?.modelChoice, low)
  manager.setChoice('model-a', second)
  const reopened = new Store(store.directory, [])
  try {
    assert.deepEqual(reopened.chat('model-a')?.modelChoice, second)
    assert.deepEqual(reopened.preferredModelChoice, second)
    reopened.setPreferredModelChoice(first)
    assert.deepEqual(store.preferredModelChoice, first)
    assert.deepEqual(reopened.chat('model-a')?.modelChoice, second)
  } finally { reopened.close() }
  manager.send('model-a', 'a-2', '继续 A')
  await until(() => manager.get('model-a').status === 'ready')
  assert.deepEqual(seen.at(-1), { live: second, context: second })
  assert.deepEqual(manager.get('model-a').messages.find(message => message.id === 'a-2')?.modelChoice, second)
  manager.edit('model-a', 'a-1', 'a-edit', '编辑 A')
  await until(() => manager.get('model-a').status === 'ready')
  assert.deepEqual(seen.at(-1), { live: first, context: first })
  assert.deepEqual(manager.get('model-a').modelChoice, second)
  assert.deepEqual(manager.get('model-b').modelChoice, second)
})

test('changing one running conversation leaves the other alone and resumes with its saved choice', async t => {
  const first: ManagerChoice = { agent: 'pi', source: 'codex', model: 'first' }
  const second: ManagerChoice = { agent: 'pi', source: 'claude', model: 'second', reasoningEffort: 'high' }
  const turns: NonNullable<ReturnType<typeof liveManager.getStore>>[] = []
  const { manager } = fixture(t, async () => {
    turns.push(liveManager.getStore()!)
    return new Promise(() => {})
  })
  managerTurnChoice.run(first, () => manager.send('running-a', 'a-1', 'A'))
  managerTurnChoice.run(second, () => manager.send('running-b', 'b-1', 'B'))
  await until(() => turns.length === 2)
  const a = turns.find(turn => turn.chatId === 'running-a')!
  const b = turns.find(turn => turn.chatId === 'running-b')!
  manager.setChoice('running-a', second)
  assert.deepEqual(a.choice, second)
  assert.deepEqual(b.choice, second)
  manager.setChoice('running-b', first)
  assert.deepEqual(a.choice, second)
  assert.deepEqual(b.choice, first)
  manager.pause('running-a')
  manager.setChoice('running-a', first)
  manager.resume('running-a')
  await until(() => turns.length === 3)
  assert.deepEqual(turns[2].choice, first)
  assert.deepEqual(manager.get('running-a').modelChoice, first)
  assert.deepEqual(manager.get('running-b').modelChoice, first)
})

test('chat.create transfers only the latest request and attachments, inherits choice, and stops the source turn', async t => {
  let target = ''
  let sourceAborted = false
  let firstRejected = false
  const { manager, store } = fixture(t, async ({ messages }) => ({ kind: 'direct', agent: 'pi', text: '', input: messages.at(-1)!.text }),
    async (_agent, input, _cwd, signal, options) => {
      const tool = options.controlTool!
      if (input === '旧任务') {
        await assert.rejects(tool.execute('first', { action: 'chat.create' }), /最新需求/)
        firstRejected = true
        return '旧任务完成'
      }
      if (options.chatId === 'source') {
        const emit = toolReporter(options.onActivity, 'scope')
        emit('transfer', 'alpha_control', 'running', '管理 Alpha')
        options.onSubagent?.({ subagentId: 'helper', parentToolCallId: 'scope:spawn', task: 'task', status: 'running', startedAt: new Date().toISOString(),
          activities: [{ at: new Date().toISOString(), message: '读取', tool: { id: 'helper:read', name: 'read', state: 'running' } }] })
        const result = await tool.execute('transfer', { action: 'chat.create' })
        target = (result.details as { chatId: string }).chatId
        sourceAborted = signal.aborted
        return '不能把这段回复写回原会话'
      }
      await assert.rejects(tool.execute('loop', { action: 'chat.create' }), /最新需求/)
      return '新任务完成'
    })
  const path = realpathSync.native(mkdtempSync(join(store.directory, 'project-')))
  const choice: ManagerChoice = { agent: 'pi', model: 'test-model' }
  managerTurnChoice.run(choice, () => manager.send('source', 'old', '旧任务', path))
  await until(() => manager.get('source').status === 'ready')
  assert.equal(firstRejected, true)
  manager.send('source', 'new', '独立新需求', undefined, undefined, false, false,
    [{ name: 'new.txt', type: 'text/plain', data: Buffer.from('new attachment').toString('base64') }])
  await until(() => !!target && manager.get(target).status === 'ready')
  const parent = manager.get('source'), child = manager.get(target)
  assert.equal(sourceAborted, true)
  assert.equal(parent.status, 'ready')
  assert.equal(parent.messages.find(item => item.id === 'new')?.forwardedChatId, target)
  assert.equal(parent.messages.at(-1)?.text, '已转到新会话处理。')
  const receipt = parent.messages.at(-1)!
  assert.equal(receipt.activities?.find(entry => entry.tool?.id === 'scope:transfer')?.tool?.state, 'succeeded')
  assert.equal(receipt.subagents?.[0].status, 'cancelled')
  assert.equal(receipt.subagents?.[0].activities?.[0].tool?.state, 'cancelled')
  assert.equal(child.workspacePath, path)
  assert.deepEqual(child.modelChoice, choice)
  assert.deepEqual(child.messages.filter(item => item.role === 'user').map(item => item.text), ['独立新需求'])
  assert.equal(child.messages[0].attachments?.[0].name, 'new.txt')
  assert.equal(child.memory, undefined)
  assert.equal(store.chatSummaries().length, 2)
  manager.send('source', 'new', '独立新需求', undefined, undefined, false, false,
    [{ id: child.messages[0].attachments![0].id }])
  assert.equal(store.chatSummaries().length, 2)
})


test('editing a transferred message starts a fresh handoff without overwriting the old child', async t => {
  const targets: string[] = []
  const { manager, store } = fixture(t, async ({ messages }) => ({ kind: 'direct', agent: 'pi', text: '', input: messages.at(-1)!.text }),
    async (_agent, input, _cwd, _signal, options) => {
      if (input === 'original' || options.chatId !== 'edit-source') return 'done'
      assert.equal(manager.get('edit-source').messages.findLast(item => item.role === 'user')?.forwardedChatId, undefined)
      const receipt = await options.controlTool!.execute('transfer', { action: 'chat.create' })
      targets.push((receipt.details as { chatId: string }).chatId)
      return ''
    })
  manager.send('edit-source', 'first', 'original')
  await until(() => manager.get('edit-source').status === 'ready')
  manager.send('edit-source', 'second', 'new requirement')
  await until(() => targets.length === 1 && manager.get(targets[0]).status === 'ready')
  const firstChild = manager.get(targets[0])
  manager.edit('edit-source', 'second', 'edited', 'edited requirement')
  await until(() => targets.length === 2 && manager.get(targets[1]).status === 'ready')
  assert.notEqual(targets[0], targets[1])
  assert.deepEqual(manager.get(targets[0]), firstChild)
  assert.equal(manager.get(targets[1]).messages[0].text, 'edited requirement')
  // Reusing an ID after editing away its original message must not overwrite its child.
  manager.edit('edit-source', 'first', 'reset', 'original')
  await until(() => manager.get('edit-source').status === 'ready')
  manager.send('edit-source', 'second', 'another requirement')
  await until(() => targets.length === 3 && manager.get(targets[2]).status === 'ready')
  assert.equal(new Set(targets).size, 3)
  assert.deepEqual(manager.get(targets[0]), firstChild)
  assert.equal(store.chatSummaries().length, 4)
})

test('chat.create rejects a stale request when newer steering is already queued', async t => {
  let release!: () => void
  let executing = false
  const gate = new Promise<void>(resolve => { release = resolve })
  const { manager, store } = fixture(t, async ({ messages }) => ({ kind: 'direct', agent: 'pi', text: '', input: messages.at(-1)!.text }),
    async (_agent, input, _cwd, _signal, options) => {
      if (input !== 'candidate') return 'done'
      executing = true
      await gate
      await assert.rejects(options.controlTool!.execute('stale', { action: 'chat.create' }), /最新需求/)
      return 'candidate done'
    })
  manager.send('source', 'first', 'original')
  await until(() => manager.get('source').status === 'ready')
  manager.send('source', 'second', 'candidate')
  await until(() => executing)
  manager.send('source', 'third', 'latest steering')
  release()
  await until(() => manager.get('source').status === 'ready')
  assert.equal(store.chatSummaries().length, 1)
  assert.equal(manager.get('source').messages.some(item => item.forwardedChatId), false)
})
