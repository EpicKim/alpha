import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import test, { type TestContext } from 'node:test'
import type { executeManagerTask } from './agents'
import { Manager } from './manager'
import { TestRunner as Runner } from './runner-fixture'
import { Store } from './store'
import { createProjectDirectory, projectHandoffContext } from './project-initialization'
import { removeWorkspace } from '../src/manager-workspaces'
import type { ManagerChat } from '../shared/manager'
import { managerTurnChoice } from './manager-models'

function directory(t: TestContext, cleanup = true) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'alpha-project-init-')))
  if (cleanup) t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}
async function until(check: () => boolean) {
  for (let i = 0; i < 400; i++) { if (check()) return; await wait(5) }
  assert.fail('等待项目 Agent 超时')
}
const discovery = async () => ({ agents: [{ id: 'pi' as const, name: 'Pi', available: true, detail: '' }], sources: [], selectedSource: null })

test('project directories have safe names and collisions never reuse existing contents', t => {
  const root = directory(t)
  mkdirSync(join(root, '星笺'))
  writeFileSync(join(root, '星笺', 'keep.txt'), 'keep')
  assert.equal(createProjectDirectory(root, '星笺'), join(root, '星笺-2'))
  assert.equal(createProjectDirectory(root, '星笺'), join(root, '星笺-3'))
  assert.equal(readFileSync(join(root, '星笺', 'keep.txt'), 'utf8'), 'keep')
  for (const name of ['', '../escape', 'a/b', 'a\\b', '.', '..', 'C:escape', 'nul', 'CON.txt', 'a.', 'a\0b']) {
    assert.throws(() => createProjectDirectory(root, name), /项目文件夹名称/)
  }
})

for (const workspaceBound of [false, true]) test(`${workspaceBound ? 'workspace Agent' : '小A'} initializes one independent workspace Agent, hands off discussion and starts real work`, async t => {
  const root = directory(t, false)
  const store = new Store(join(root, 'db'), [])
  const runner = new Runner(store, async () => '')
  const previousHistory = { current: root, paths: [root] }
  store.saveWorkspaceHistory(0, previousHistory)
  const parentWorkspace = workspaceBound ? join(root, '原项目') : undefined
  if (parentWorkspace) { mkdirSync(parentWorkspace); writeFileSync(join(parentWorkspace, 'keep.txt'), 'original') }
  let receipt: { name: string; workspacePath: string; chatId: string } | undefined
  let childCalls = 0
  let childInput = ''
  const execute: typeof executeManagerTask = async (_agent, input, cwd, signal, options) => {
    if (options.workspacePath === parentWorkspace) {
      assert.ok(options.controlTool)
      const args = { action: 'workspace.create', name: '星笺', task: '实现一个本地 Markdown 笔记应用，交付可运行版本并验证。' }
      const first = await options.controlTool.execute('create', args, signal)
      const second = await options.controlTool.execute('retry', args, signal)
      assert.deepEqual(second, first)
      receipt = first.details as typeof receipt
      return `${receipt!.name} agent已经初始化，已开始工作。`
    }
    assert.ok(options.controlTool)
    childCalls++
    childInput = input
    writeFileSync(join(cwd, 'started.txt'), 'project agent executed')
    return '已完成笔记应用的第一步。'
  }
  const manager = new Manager(store, runner, async () => ({ kind: 'reply', text: '请继续描述' }), discovery, execute, root)
  t.after(async () => { await manager.shutdown(); runner.cancelAll(); store.close(); rmSync(root, { recursive: true, force: true }) })
  manager.send('parent', 'idea', '我想做独立的笔记应用，支持 Markdown 和离线保存。', parentWorkspace)
  await until(() => manager.get('parent').status === 'ready')
  const earlier = manager.get('parent')
  earlier.messages[0].text = 'archived-original-'.repeat(10000)
  earlier.memory = { throughId: earlier.messages.at(-1)!.id, text: '用户要求支持 Markdown 和离线保存。' }
  store.saveChat(earlier)
  const choice = { source: 'codex' as const, agent: 'pi' as const, model: 'fixture-model', reasoningEffort: 'high' as const }
  const lastChoice = { ...choice, model: 'latest-model', reasoningEffort: 'low' as const }
  store.setWorkspaceChoice(root, lastChoice)
  managerTurnChoice.run(choice, () => manager.send('parent', 'build', '就按刚刚的想法开始做。', undefined, undefined, true))
  await until(() => !!receipt && manager.get(receipt.chatId).status === 'ready' && manager.get('parent').status === 'ready')
  assert.equal(childCalls, 1)
  assert.equal(receipt!.workspacePath, join(root, '星笺'))
  assert.equal(readFileSync(join(receipt!.workspacePath, 'started.txt'), 'utf8'), 'project agent executed')
  assert.match(childInput, /Markdown 和离线保存/)
  assert.match(childInput, /交付可运行版本并验证/)
  assert.doesNotMatch(childInput, /archived-original/)
  assert.ok(childInput.length < 25000)
  const child = manager.get(receipt!.chatId)
  assert.deepEqual(child.modelChoice, lastChoice)
  assert.deepEqual(store.workspaceChoice(child.workspacePath!), lastChoice)
  assert.deepEqual(child.projectOrigin, { chatId: 'parent', messageId: 'build' })
  assert.equal(child.messages[0].minimalMode, true)
  assert.equal(manager.get('parent').workspacePath, parentWorkspace)
  if (parentWorkspace) assert.deepEqual(readdirSync(parentWorkspace), ['keep.txt'])
  assert.match(childInput, /不要为本次交接重复创建项目/)
  assert.match(manager.get('parent').messages.at(-1)!.text, /星笺 agent已经初始化/)
  assert.equal(manager.list().filter(item => item.projectOrigin).length, 1)
  assert.deepEqual(readdirSync(root).filter(name => name.startsWith('星笺')), ['星笺'])
  const { revision, history } = store.workspaceHistory
  assert.deepEqual(history, { ...previousHistory, paths: [root, receipt!.workspacePath] })
  const removed = removeWorkspace(history!, receipt!.workspacePath)
  store.saveWorkspaceHistory(revision, removed)
  manager.send('parent', 'build', '就按刚刚的想法开始做。', undefined, undefined, true)
  assert.equal(childCalls, 1)
  manager.send(child.id, 'followup', '继续验证离线保存。', undefined, undefined, true)
  await until(() => manager.get(child.id).status === 'ready')
  assert.deepEqual(manager.get(child.id).projectOrigin, child.projectOrigin)
  const reopened = new Store(store.directory, [])
  try {
    assert.deepEqual(reopened.workspaceHistory.history, removed)
    assert.deepEqual(reopened.chatSummaries().find(item => item.id === child.id)?.projectOrigin, child.projectOrigin)
  } finally { reopened.close() }
})

test('discussion alone creates no project; failed initialization cannot report success', async t => {
  const root = directory(t, false)
  const store = new Store(join(root, 'db'), [])
  const runner = new Runner(store, async () => '')
  const execute: typeof executeManagerTask = async (_agent, input, _cwd, signal, options) => {
    assert.ok(options.controlTool)
    if (input.includes('只讨论')) return '先讨论需求。'
    await assert.rejects(options.controlTool.execute('bad', { action: 'workspace.create', name: '../escape', task: '开始开发' }, signal), /项目文件夹名称/)
    return '初始化失败：项目名称无效。'
  }
  const manager = new Manager(store, runner, undefined, discovery, execute, root)
  t.after(async () => { await manager.shutdown(); runner.cancelAll(); store.close(); rmSync(root, { recursive: true, force: true }) })
  manager.send('discussion', 'first', '只讨论新项目，不要创建。', undefined, undefined, true)
  await until(() => manager.get('discussion').status === 'ready')
  manager.send('bad', 'first', '创建项目。', undefined, undefined, true)
  await until(() => manager.get('bad').status === 'ready')
  assert.equal(manager.list().filter(item => item.projectOrigin).length, 0)
  assert.deepEqual(readdirSync(root), ['db'])
})

test('project handoff bounds unsummarized history and preserves recent corrections', () => {
  const parent: ManagerChat = { id: 'parent', title: '讨论', updatedAt: '', status: 'ready', messages: [
    { id: 'old', role: 'user', text: 'early-history-'.repeat(10000), createdAt: '' },
    { id: 'large', role: 'assistant', text: 'x'.repeat(50000) + '最近的设计决定', createdAt: '' },
    { id: 'latest', role: 'user', text: '最新修正：离线优先，不要登录。', createdAt: '' },
  ] }
  const context = projectHandoffContext(parent)
  assert.ok(JSON.stringify(context).length < 25000)
  assert.ok(context.notice)
  assert.equal(context.messages.at(-1)!.text, parent.messages.at(-1)!.text)
  assert.match(context.messages[0].text, /最近的设计决定/)
  assert.doesNotMatch(JSON.stringify(context), /early-history/)
  assert.equal(parent.messages[1].text.length, 50000 + '最近的设计决定'.length)
  parent.memory = { throughId: 'missing', text: '失效的摘要' }
  assert.equal(projectHandoffContext(parent).summary, undefined)
})

test('import snapshots the last selection; later changes stay with their Agent', t => {
  const root = directory(t, false)
  const path = join(root, 'imported')
  mkdirSync(path)
  const store = new Store(join(root, 'db'), [])
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }) })
  const first = { agent: 'pi' as const, model: 'first', reasoningEffort: 'high' as const }
  const second = { ...first, model: 'second', reasoningEffort: 'low' as const }
  store.setWorkspaceChoice('', first)
  store.saveWorkspaceHistory(0, { current: path, paths: [path] })
  store.setWorkspaceChoice('', second)
  const reopened = new Store(store.directory, [])
  try {
    assert.deepEqual(reopened.workspaceChoice(path), first)
    assert.deepEqual(reopened.workspaceChoice(''), second)
    reopened.saveWorkspaceHistory(1, { current: '', paths: [], trashedPaths: [path] })
    reopened.saveWorkspaceHistory(2, { current: path, paths: [path] })
    assert.deepEqual(reopened.workspaceChoice(path), first)
    reopened.saveWorkspaceHistory(3, { current: '', paths: [], trashedPaths: [path] })
    reopened.saveWorkspaceHistory(4, { current: '', paths: [] })
    reopened.saveWorkspaceHistory(5, { current: path, paths: [path] })
    assert.deepEqual(reopened.workspaceChoice(path), second)
  } finally { reopened.close() }
})

test('workspace.create without a task registers one empty workspace and never launches the Agent', async t => {
  const root = directory(t, false)
  const store = new Store(join(root, 'db'), [])
  const runner = new Runner(store, async () => '')
  const oldPath = join(root, '读书笔记')
  mkdirSync(oldPath)
  store.saveWorkspaceHistory(0, { current: oldPath, paths: [oldPath] })
  store.saveWorkspaceHistory(1, { current: '', paths: [], trashedPaths: [oldPath] })
  rmSync(oldPath, { recursive: true })
  let calls = 0
  const execute: typeof executeManagerTask = async (_agent, _input, _cwd, signal, { controlTool }) => {
    calls++
    assert.ok(controlTool)
    const args = { action: 'workspace.create', name: '读书笔记' }
    const first = await controlTool.execute('first', args, signal)
    const retry = await controlTool.execute('retry', args, signal)
    assert.deepEqual(retry, first)
    await assert.rejects(controlTool.execute('rename', { ...args, name: '其他项目' }, signal), /最多创建一个工作区/)
    await assert.rejects(controlTool.execute('change', { ...args, task: '开始执行' }, signal), /最多创建一个工作区/)
    assert.equal(JSON.parse((first.content[0] as { text: string }).text).taskStarted, false)
    return '已创建空工作区。'
  }
  const manager = new Manager(store, runner, undefined, discovery, execute, root)
  t.after(async () => { await manager.shutdown(); runner.cancelAll(); store.close(); rmSync(root, { recursive: true, force: true }) })
  manager.send('parent', 'new', '建一个空工作区，叫读书笔记。', undefined, undefined, true)
  await until(() => manager.get('parent').status !== 'pending')
  assert.equal(manager.get('parent').status, 'ready')
  const child = manager.list().find(chat => chat.projectOrigin)!
  assert.deepEqual(manager.get(child.id).messages, [])
  assert.equal(child.status, 'ready')
  assert.equal(calls, 1)
  assert.equal(child.workspacePath, join(root, '读书笔记-2'))
  assert.deepEqual(store.workspaceHistory.history, { current: '', paths: [child.workspacePath], trashedPaths: [oldPath] })
  assert.deepEqual(readdirSync(child.workspacePath!), [])
})
