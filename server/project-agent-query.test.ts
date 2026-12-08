import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import test, { type TestContext } from 'node:test'
import { seedWorkflows } from '../shared/seed'
import type { ManagerChat } from '../shared/manager'
import type { Run } from '../shared/types'
import { projectAgentQuery } from './project-agent-query'
import { appendManagerActivity } from './agent-progress'
import { toolReporter } from './tool-activity'
import { projectAgentTool } from './project-agent-tool'
import { projectGitSummary } from './git-changes'
import { authorizeTerminal, fileQuestions, withFileAccess } from './file-access'
import { Store } from './store'

const base = 'http://127.0.0.1:5566/api/manager/agents'
async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'alpha-agent-query-'))
  const store = new Store(join(dir, 'state'), [])
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }) })
  const chat: ManagerChat = { id: 'project-1', title: '设计文稿', workspacePath: dir, updatedAt: '2026-01-02', status: 'ready', messages: [
    { id: 'result', role: 'assistant', text: '已经导出文稿。', createdAt: '2026-01-01' },
    { id: 'q', role: 'assistant', kind: 'question', text: '需要哪种纸张？', createdAt: '2026-01-02' },
  ] }
  store.saveChat(chat)
  store.saveChat({ ...chat, workspacePath: undefined, id: 'main' })
  const query = (suffix = '', method = 'GET') => projectAgentQuery(store, method, new URL(base + suffix))
  return { store, dir, chat, query }
}

test('project query isolates workspace conversations, preserves questions and returns only finished results', async t => {
  const { store, chat, query } = await fixture(t)
  const original = store.chat(chat.id)
  const list = await query()
  assert.ok(list.agents)
  assert.deepEqual(list.agents.map(a => [a.id, a.status, a.waitingCount]), [['project-1', 'waiting', 1]])
  const detail = await query('/project-1')
  assert.ok('waiting' in detail)
  assert.deepEqual(detail.waiting, [{ kind: 'question', text: '需要哪种纸张？', chatId: chat.id }])
  assert.equal(detail.latestResult?.text, '已经导出文稿。')
  assert.ok(!('git' in detail) && !('messages' in detail))
  assert.deepEqual(store.chat(chat.id), original)
  for (const [suffix, method, status] of [['/main', 'GET', 404], ['/missing', 'GET', 404], ['/x/extra', 'GET', 404],
    ['', 'POST', 405], ['?include=git', 'GET', 400], ['/project-1?workspacePath=/other', 'GET', 400]] as const) {
    await assert.rejects(query(suffix, method), { status })
  }
  chat.messages.push({ id: 'answer', role: 'user', text: 'A4', createdAt: '2026-01-03' })
  store.saveChat({ ...chat, status: 'pending', activeRequestId: 'answer' })
  const active = await query('/project-1')
  assert.ok('waiting' in active && active.status === 'running' && !active.waiting.length)
  assert.equal(active.currentTask, 'A4')
  store.saveChat({ ...chat, status: 'error', error: '导出失败' })
  const failed = await query('/project-1')
  assert.ok('waiting' in failed && failed.status === 'error' && failed.latestResult?.text === '导出失败')
})

test('later sessions share one project ID, combine open waits and select the newest result', async t => {
  const { store, chat, query } = await fixture(t)
  store.saveChat({ ...chat, id: 'session-2', updatedAt: '2026-01-03', messages: [
    { id: 'latest', role: 'assistant', text: '校样已交付。', createdAt: '2026-01-03' },
  ] })
  const list = await query()
  assert.deepEqual(list.agents?.map(a => [a.id, a.sessionCount, a.status]), [['project-1', 2, 'waiting']])
  const detail = await query('/project-1')
  assert.ok('waiting' in detail)
  assert.equal(detail.latestResult?.text, '校样已交付。')
  assert.equal(detail.waiting?.[0].chatId, chat.id)
  store.saveChat({ ...chat, latestReplyId: 'q' })
  const tool = await projectAgentTool(store).execute('lookup', { id: 'project-1' })
  const snapshot = await query('/project-1')
  assert.ok('unreadCount' in snapshot && snapshot.unreadCount === 1)
  assert.deepEqual(JSON.parse((tool.content[0] as { text: string }).text), snapshot)
  assert.equal(store.chatSummaries().find(item => item.id === chat.id)?.unreadReplyId, 'q')
})

test('long replies are ordered by delivery across sessions, including their source chat', async t => {
  const { store, chat, query } = await fixture(t)
  store.saveChat({ ...chat, id: 'short-chat', messages: [
    { id: 'short', role: 'assistant', text: '先交付', createdAt: '2026-01-03' },
  ] })
  const delivered = { id: 'long', role: 'assistant' as const, text: '后交付', createdAt: '2026-01-01', deliveredAt: '2026-01-04' }
  store.saveChat({ ...chat, messages: [delivered] })
  const detail = await query('/project-1')
  assert.ok('waiting' in detail)
  assert.deepEqual(detail.latestResult, { kind: 'reply', messageId: 'long', chatId: chat.id, at: '2026-01-04', text: '后交付' })
})

test('a paused workflow keeps its chat question visible, including a decision at the end of a long report', async t => {
  const { store, chat, query } = await fixture(t)
  const workflow = seedWorkflows[0]
  store.createRun({ id: 'held', status: 'paused', workflowName: workflow.name, workflowId: workflow.id, startedAt: '2026-01-01', input: '', subagents: [] }, workflow)
  chat.messages.unshift({ id: 'launch', role: 'assistant', text: '已启动', runId: 'held', createdAt: '2026-01-01' })
  chat.messages.at(-1)!.text = '验证结果。'.repeat(140) + '是否提交？'
  store.saveChat({ ...chat, status: 'paused', paused: { manager: false, runIds: ['held'] } })
  const detail = await query('/project-1')
  assert.ok('waiting' in detail && detail.status === 'waiting')
  assert.match(detail.waiting[0].text, /是否提交？$/)
})

test('live approval is request-scoped and polling neither grants it nor exposes the command', async t => {
  const { store, chat, dir, query } = await fixture(t)
  const controller = new AbortController()
  const pending = withFileAccess(chat.id, 'turn', () => authorizeTerminal(dir, 'private-command', controller.signal))
  try {
    store.saveChat({ ...chat, status: 'pending', activeRequestId: 'turn' })
    const before = fileQuestions(chat.id)
    const detail = await query('/project-1')
    assert.ok('waiting' in detail && detail.status === 'waiting')
    assert.deepEqual(detail.waiting, [{ kind: 'approval', text: '等待授权执行终端命令', chatId: chat.id }])
    assert.deepEqual(fileQuestions(chat.id), before)
    store.saveChat({ ...chat, status: 'pending', activeRequestId: 'another-turn' })
    const newer = await query('/project-1')
    assert.ok('waiting' in newer && newer.status === 'running' && !newer.waiting.length)
  } finally {
    controller.abort(); await assert.rejects(pending)
  }
})

test('linked workflows influence status and pending saves only after completion', async t => {
  const { store, chat, query } = await fixture(t)
  const workflow = seedWorkflows[0]
  const run: Run = { id: 'r', status: 'running', workflowName: '出稿', workflowId: workflow.id, startedAt: '2026-01-03', input: '', subagents: [
    { subagentId: 'design', agent: 'pi', status: 'waiting', questions: [{ id: 'q', question: '纸张大小？' }, { id: 'old', question: '旧问题', answer: '已回答' }] },
  ] }
  store.createRun(run, workflow)
  chat.messages.push({ id: 'launch', role: 'assistant', text: '启动', runId: 'r', workflowSave: 'pending', createdAt: run.startedAt })
  store.saveChat(chat)
  const active = await query('/project-1')
  assert.ok('waiting' in active && active.status === 'waiting')
  assert.deepEqual(active.waiting, [{ kind: 'question', text: '纸张大小？', runId: 'r', subagentId: 'design', chatId: chat.id }])
  store.saveRun({ ...run, status: 'paused' })
  const paused = await query('/project-1')
  assert.ok('waiting' in paused && paused.status === 'paused' && !paused.waiting.length)
  store.saveRun({ ...run, status: 'succeeded', finishedAt: '2026-01-04', subagents: [{ subagentId: 'design', agent: 'pi', status: 'succeeded', output: '交付完成。' }] })
  const result = await query('/project-1')
  assert.ok('waiting' in result && result.latestResult?.kind === 'workflow')
  assert.match(result.latestResult.text, /交付完成/)
  assert.equal(result.waiting[0].kind, 'workflow_save')
})

test('git summary is local, read-only, scoped to the stored subdirectory and optional', async t => {
  const { store, dir, chat, query } = await fixture(t)
  const root = join(dir, 'repo'), sub = join(root, 'project')
  await mkdir(sub, { recursive: true })
  store.saveChat({ ...chat, workspacePath: sub })
  assert.deepEqual(await projectGitSummary(sub), { state: 'not_repository' })
  assert.deepEqual(await projectGitSummary(join(dir, 'missing')), { state: 'unavailable' })
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root })
  git('init', '-qb', 'main')
  await writeFile(join(sub, 'a'), 'a'); git('add', '.')
  await writeFile(join(sub, 'a'), 'b'); await writeFile(join(sub, 'b'), 'c'); await writeFile(join(root, 'sibling'), 'd')
  const index = join(root, '.git/index')
  const before = await stat(index)
  const detail = await query('/project-1?include=git')
  assert.ok('git' in detail)
  assert.deepEqual(detail.git, { state: 'repository', branch: 'main', head: null, upstream: null, ahead: null, behind: null, staged: 1, unstaged: 1, untracked: 1 })
  assert.equal((await stat(index)).mtimeMs, before.mtimeMs)
})

// Run the actual package bin and route with the test store. Capture HTTP transport in the child
// so the suite never binds a debug port or depends on the developer's running Alpha instance.
test('package CLI emits contract JSON, readable output and nonzero errors', async t => {
  const { query } = await fixture(t)
  const bin = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')).bin.alpha
  const cli = fileURLToPath(new URL('../' + bin, import.meta.url))
  const run = async (suffix: string, args: string[], status = 200) => {
    const body = status === 200 ? await query(suffix) : { error: '项目 Agent 不存在。' }
    const intercept = `globalThis.fetch = async (url, init) => {
      if (String(url) !== ${JSON.stringify(base + suffix)} || (init.method ?? 'GET') !== 'GET') throw Error('unexpected request');
      return Response.json(${JSON.stringify(body)}, { status: ${status} }); }`
    return promisify(execFile)(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(intercept), cli, ...args], { env: { ...process.env, ALPHA_URL: 'http://127.0.0.1:5566' } })
  }
  assert.deepEqual(JSON.parse((await run('', ['agents', '--json'])).stdout), await query())
  assert.match((await run('', ['agents'])).stdout, /project-1.*等待处理/)
  const human = (await run('/project-1', ['agent', 'project-1'])).stdout
  assert.match(human, /最近结果.*已经导出文稿/)
  assert.match(human, /待处理.*project-1.*需要哪种纸张/)
  assert.equal(JSON.parse((await run('/project-1?include=git', ['agent', 'project-1', '--git', '--json'])).stdout).git.state, 'not_repository')
  await assert.rejects(run('/missing', ['agent', 'missing', '--json'], 404), { code: 1, stdout: '', stderr: /HTTP 404/ })
  await assert.rejects(run('', ['agents', '--git']), { code: 1, stdout: '', stderr: /alpha agents/ })
})

test('tool follows project → session → ordered calls for the latest user turn across replies', async t => {
  const { store, chat } = await fixture(t)
  const activities = Array.from({ length: 26 }, (_, i) => ({ at: String(i).padStart(2, '0'), message: '',
    tool: { id: String(i), name: 'run_terminal', state: 'succeeded' as const, resultSummary: '退出码 0' } }))
  store.saveChat({ ...chat, id: 'new-chat', updatedAt: '2026-01-04', messages: [
    { ...chat.messages[0], activities }, { id: 'ask', role: 'user', text: '检查顺序', createdAt: '2026-01-04' },
    { ...chat.messages[0], id: 'work', activities: activities.slice(0, 20) },
    { ...chat.messages[0], id: 'review', activities: activities.slice(20) },
  ] })
  const tool = projectAgentTool(store)
  const lookup = async (args: Record<string, unknown>) => JSON.parse(((await tool.execute('lookup', args)).content[0] as { text: string }).text)
  const { agents: [project] } = await lookup({})
  const { latestChatId: chatId } = await lookup({ id: project.id })
  assert.equal(chatId, 'new-chat')
  const args = { id: project.id, chatId }
  const first = await lookup(args)
  assert.equal(first.request.id, 'ask')
  assert.equal(first.totalCalls, 26)
  assert.equal(first.calls.length, 25)
  const last = await lookup({ ...args, offset: first.nextOffset })
  assert.equal(last.calls[0].sequence, 26)
  assert.equal(last.calls[0].messageId, 'review')
  assert.equal(last.nextOffset, null)
  await assert.rejects(lookup({ chatId }))
  await assert.rejects(lookup({ ...args, chatId: 'main' }), { status: 404 })
})

test('session pages retain all calls after the live activity window rolls over', async t => {
  const { store, chat } = await fixture(t)
  const reply = chat.messages[0]
  const emit = toolReporter(label => appendManagerActivity(reply, label), 'test')
  for (let i = 0; i < 65; i++) emit(String(i), 'read_file', 'running', 'start')
  for (let i = 64; i >= 0; i--) emit(String(i), 'read_file', 'succeeded', 'done', { resultSummary: String(i) })
  assert.equal(reply.activities?.length, 60)
  store.saveChat({ ...chat, messages: [{ id: 'ask', role: 'user', text: 'inspect', createdAt: chat.updatedAt }, reply] })
  const tool = projectAgentTool(store)
  const summaries: string[] = []
  let offset: number | null = 0
  while (offset !== null) {
    const result = await tool.execute('lookup', { id: chat.id, chatId: chat.id, offset })
    const page = JSON.parse((result.content[0] as { text: string }).text)
    assert.equal(page.totalCalls, 65)
    assert.equal(page.calls[0].sequence, offset + 1)
    for (const call of page.calls) {
      assert.equal(call.state, 'succeeded')
      summaries.push(call.resultSummary)
    }
    offset = page.nextOffset
  }
  assert.deepEqual(summaries, Array.from({ length: 65 }, (_, i) => String(i)))
})

test('session query distinguishes live, transferred and interrupted calls', async t => {
  const { store, chat } = await fixture(t)
  const reply = chat.messages[0]
  const emit = toolReporter(label => appendManagerActivity(reply, label), 'transfer')
  emit('move', 'alpha_control', 'running', 'start')
  emit('read', 'read_file', 'running', 'start')
  const tool = projectAgentTool(store)
  const lookup = async () => {
    const result = await tool.execute('lookup', { id: chat.id, chatId: chat.id })
    return JSON.parse((result.content[0] as { text: string }).text)
  }
  chat.messages = [reply]
  store.saveChat(chat)
  assert.equal((await lookup()).totalCalls, 0)
  chat.messages.unshift({ id: 'ask', role: 'user', text: 'inspect', createdAt: chat.updatedAt })
  store.saveChat({ ...chat, status: 'pending', activeAssistantId: reply.id })
  assert.equal((await lookup()).calls[1].state, 'running')
  Object.assign(reply.activities![0].tool!, { state: 'succeeded', resultSummary: 'continued in a new chat' })
  store.saveChat(chat)
  const page = await lookup()
  assert.equal(page.calls[0].state, 'succeeded')
  assert.equal(page.calls[0].resultSummary, 'continued in a new chat')
  assert.equal(page.calls[1].state, 'cancelled')
})
