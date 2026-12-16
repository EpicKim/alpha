import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import { chatScope, nextOccurrence, scheduleScope } from '../shared/schedule'
import { workspaceChats } from '../src/manager-workspaces'
import { replyLanguageKey } from '../shared/alpha-settings'
import { displayPrompt, editPrompt, encodeMentions, mentionOptions } from '../src/schedule-mentions'
import { Manager } from './manager'
import { managerTurnChoice } from './manager-models'
import { TestRunner } from './runner-fixture'
import { deleteSchedule, editSchedule, pauseSchedule, saveSchedule, scheduleSummary, scheduleView } from './scheduler'
import { Store } from './store'

test('weekly slots follow local weekdays and interval slots retain their anchor after sleep', () => {
  const fri = new Date(2026, 11, 11, 10).getTime()
  assert.equal(nextOccurrence({ kind: 'weekly', time: '10:00', days: [1, 2, 3, 4, 5] }, fri), new Date(2026, 11, 14, 10).getTime())
  assert.equal(nextOccurrence({ kind: 'interval', anchor: fri, hours: 12 }, fri + 25 * 3600000), fri + 36 * 3600000)
})

test('each due occurrence creates one independent manager conversation in the schedule agent', async t => {
  const path = realpathSync(mkdtempSync(join(tmpdir(), 'schedule-')))
  const store = new Store(path, [])
  const runner = new TestRunner(store, async () => '')
  const choice = { agent: 'pi', model: 'test', reasoningEffort: 'medium' } as const
  const manager = new Manager(store, runner, undefined, async () => ({ agents: [{ id: 'pi', available: true, detail: '', name: 'Test' }], sources: [], selectedSource: null }),
    async (_agent, input, cwd, _signal, options) => {
      assert.deepEqual(managerTurnChoice.getStore(), choice)
      assert.equal(options.replyLanguage, 'en')
      assert.equal(cwd, path)
      return 'reply: ' + input
    })
  t.after(async () => { await manager.shutdown(); store.close(); rmSync(path, { recursive: true }) })
  store.saveClientPreferences({ [replyLanguageKey(scheduleScope)]: 'en', [replyLanguageKey(path)]: 'zh-CN' })
  const anchor = Date.now() + 3600000
  const body = { name: 'Test', prompt: 'hello', workspacePath: path, timing: { kind: 'interval', hours: 1, anchor }, enabled: true }
  assert.throws(() => saveSchedule(store, { ...body, timing: { kind: 'weekly', days: [], time: '10:00' } }, choice))
  const task = saveSchedule(store, body, choice)
  assert.equal(store.dueScheduleIds(anchor - 1).length, 0)
  for (const time of [anchor, anchor, anchor + 3600000]) manager.startScheduled(task.id, time)
  const chats = manager.list()
  assert.equal(chats.length, 2)
  for (const chat of chats) {
    for (let retry = 0; manager.get(chat.id).status === 'pending' && retry < 200; retry++) await wait(10)
    assert.equal(manager.get(chat.id).messages.at(-1)?.text, 'reply: hello')
    assert.equal(chatScope(chat), scheduleScope)
  }
  assert.equal(workspaceChats(chats, path).length, 0)
  assert.equal(workspaceChats(chats, scheduleScope).length, 2)
  store.setWorkspaceChoice(path, choice)
  const other = { ...choice, model: 'other' }
  manager.setChoice(chats[0].id, other)
  assert.deepEqual(store.workspaceChoice(scheduleScope), other)
  assert.deepEqual(store.workspaceChoice(path), choice)
  assert.equal(store.schedule(task.id)?.modelChoice.model, 'test')
  saveSchedule(store, { ...body, revision: task.revision, enabled: false }, choice, task.id)
  assert.equal(store.dueScheduleIds(anchor + 2 * 3600000).length, 0)
  store.deleteSchedule(task.id)
  assert.deepEqual(store.schedules(), [])
  assert.equal(manager.list().length, 2)
})

test('manual runs start fresh chats for active and paused tasks and preserve the next scheduled slot', async t => {
  const path = realpathSync(mkdtempSync(join(tmpdir(), 'schedule-now-')))
  const store = new Store(path, [])
  let executions = 0
  const manager = new Manager(store, new TestRunner(store, async () => ''), undefined,
    async () => ({ agents: [{ id: 'pi', available: true, detail: '', name: 'Test' }], sources: [], selectedSource: null }),
    async (_agent, input) => { executions++; return 'ran ' + input })
  t.after(async () => { await manager.shutdown(); store.close(); rmSync(path, { recursive: true }) })
  const now = Date.now()
  const choice = { agent: 'pi', model: 'test' } as const
  const task = saveSchedule(store, { name: 'Manual', prompt: 'once', workspacePath: path, enabled: true,
    timing: { kind: 'interval', hours: 1, anchor: now + 3600000 } }, choice)
  assert.throws(() => manager.runScheduleNow(task.id, task.revision, undefined), /请求 ID/)
  const first = manager.runScheduleNow(task.id, task.revision, 'first')
  assert.equal(first.created, true)
  assert.equal(store.schedule(task.id)?.nextRun, task.nextRun)
  // An outstanding scheduled occurrence still runs once alongside the manual run.
  manager.startScheduled(task.id, task.nextRun!)
  manager.startScheduled(task.id, task.nextRun!)
  assert.equal(manager.list().length, 2)
  const paused = pauseSchedule(store, task.id, task.revision)
  const retried = manager.runScheduleNow(task.id, task.revision, 'first')
  assert.equal(retried.chat.id, first.chat.id)
  assert.equal(retried.created, false)
  assert.throws(() => manager.runScheduleNow(task.id, task.revision, 'second'), /任务已更改/)
  const second = manager.runScheduleNow(task.id, paused.revision, 'second')
  assert.equal(second.created, true)
  assert.notEqual(first.chat.id, second.chat.id)
  assert.deepEqual(scheduleView(store.schedule(task.id)!), paused)
  for (const { id } of manager.list()) {
    for (let retry = 0; manager.get(id).status === 'pending' && retry < 200; retry++) await wait(10)
    const chat = manager.get(id)
    assert.equal(chatScope(chat), scheduleScope)
    assert.equal(chat.messages.at(-1)?.text, 'ran once')
  }
  const replay = manager.runScheduleNow(task.id, paused.revision, 'second')
  assert.equal(replay.created, false)
  assert.equal(replay.chat.id, second.chat.id)
  assert.equal(replay.chat.status, 'ready')
  assert.equal(manager.list().length, 3)
  assert.equal(executions, 3)
})

test('edits preserve a due slot, stale editors cannot undo a pause, and offline tasks can be stopped', t => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'schedule-edit-')))
  const store = new Store(directory, [])
  t.after(() => { store.close(); rmSync(directory, { recursive: true }) })
  const choice = { agent: 'pi', model: 'test' } as const
  const cwd = mkdtempSync(join(directory, 'task-'))
  const body = { name: 'before', prompt: 'test', workspacePath: cwd, enabled: true,
    timing: { kind: 'weekly', time: '08:00', days: [1, 3] } }
  const created = saveSchedule(store, body, choice)
  const due = Date.now() - 1000
  const task = store.schedule(created.id)!
  store.saveSchedule({ ...task, nextRun: due })
  const edited = saveSchedule(store, { ...body, revision: created.revision, name: 'after', timing: { ...body.timing, days: [3, 1] } }, choice, task.id)
  assert.equal(edited.nextRun, due)
  assert.deepEqual(store.dueScheduleIds(Date.now()), [task.id])
  const retimed = saveSchedule(store, { ...body, name: 'after', revision: edited.revision, timing: { ...body.timing, time: '11:00' } }, choice, task.id)
  assert.ok(retimed.nextRun! > Date.now())
  rmSync(cwd, { recursive: true })
  const paused = pauseSchedule(store, task.id, retimed.revision)
  assert.throws(() => saveSchedule(store, { ...body, revision: retimed.revision }, choice, task.id), /任务已更改/)
  assert.throws(() => deleteSchedule(store, task.id, edited.revision), /任务已更改/)
  assert.equal(store.schedule(task.id)?.nextRun, null)
  assert.deepEqual(store.dueScheduleIds(Date.now() + 8 * 86400000), [])
  assert.deepEqual(scheduleView(store.schedule(task.id)!), paused)
  deleteSchedule(store, task.id, paused.revision)
  assert.throws(() => pauseSchedule(store, task.id, paused.revision), /任务已删除/)
})

test('manual and scheduled runs use the task’s own script while edits and deletions stay isolated', async t => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'schedule-scripts-')))
  const store = new Store(directory, [])
  const manager = new Manager(store, new TestRunner(store, async () => ''), undefined,
    async () => ({ agents: [{ id: 'pi', available: true, detail: '', name: 'Test' }], sources: [], selectedSource: null }),
    async () => 'done')
  t.after(async () => { await manager.shutdown(); store.close(); rmSync(directory, { recursive: true }) })
  const choice = { agent: 'pi', model: 'test' } as const
  const body = { name: 'Inspection', prompt: 'node {{script:inspect.mjs}}', workspacePath: directory, enabled: true,
    timing: { kind: 'interval', hours: 1, anchor: Date.now() + 3600000 }, scripts: [{ name: 'inspect.mjs', content: 'console.log(1)\n' }] }
  const first = saveSchedule(store, body, choice)
  const second = saveSchedule(store, { ...body, scripts: [{ name: 'inspect.mjs', content: 'console.log(2)' }] }, choice)
  const path = join(directory, 'schedules', first.id, 'inspect.mjs')
  assert.equal(readFileSync(path, 'utf8'), body.scripts[0].content)
  assert.equal(store.schedule(first.id)?.prompt, body.prompt)
  const view = editSchedule(store, first.id)
  assert.equal(view.prompt, body.prompt)
  assert.deepEqual(view.scripts, body.scripts)
  assert.equal('scripts' in scheduleSummary(view), false)
  manager.runScheduleNow(first.id, view.revision, 'now')
  manager.startScheduled(first.id, first.nextRun!)
  assert.equal(manager.list().length, 2)
  for (const { id } of manager.list()) assert.equal(manager.get(id).messages[0].text, 'node ' + path)
  assert.equal(editSchedule(store, first.id).revision, first.revision)
  writeFileSync(path, 'external edit')
  assert.throws(() => saveSchedule(store, { ...view }, choice, first.id), /任务已更改/)
  assert.throws(() => deleteSchedule(store, first.id, first.revision), /任务已更改/)
  const updated = saveSchedule(store, { ...editSchedule(store, first.id), name: 'Renamed',
    scripts: [{ name: 'inspect.mjs', content: 'updated' }] }, choice, first.id)
  assert.equal(readFileSync(path, 'utf8'), 'updated')
  assert.throws(() => store.transaction(() => { store.deleteSchedule(first.id); throw new Error('abort') }), /abort/)
  assert.equal(readFileSync(path, 'utf8'), 'updated')
  deleteSchedule(store, first.id, updated.revision)
  assert.equal(existsSync(path), false)
  assert.equal(existsSync(store.scheduleDirectory(first.id)), false)
  assert.equal(readFileSync(join(store.scheduleDirectory(second.id), 'inspect.mjs'), 'utf8'), 'console.log(2)')
  rmSync(join(store.scheduleDirectory(second.id), 'inspect.mjs'))
  assert.throws(() => manager.runScheduleNow(second.id, editSchedule(store, second.id).revision, 'missing'), /脚本缺失/)
})

test('script mentions round-trip without changing emails, unrelated mentions or longer filenames', () => {
  const scripts = ['run', 'run.js', '巡检.mjs'].map(name => ({ name, content: 'ok' }))
  const text = 'node "@run.js"，执行@巡检.mjs。@run @run.js.bak @runner @runXjs dev@run.js @team'
  const encoded = encodeMentions(text, scripts)
  assert.equal(encoded, 'node "{{script:run.js}}"，执行{{script:巡检.mjs}}。{{script:run}} @run.js.bak @runner @runXjs dev@run.js @team')
  assert.equal(displayPrompt(encoded), text)
  assert.equal(encodeMentions(text, []), text)
})

test('editing text preserves unrelated literal mentions and the exact referenced script', () => {
  const scripts = ['run', 'run.js'].map(name => ({ name, content: 'ok' }))
  const prompt = 'cp {{script:run}}.js {{script:run.js}}.bak @run.js'
  const value = displayPrompt(prompt)
  assert.equal(editPrompt(prompt, value + '!', value.length + 1, scripts), prompt + '!')
  assert.equal(editPrompt(prompt, 'do ' + value, 3, scripts), 'do ' + prompt)
  assert.equal(editPrompt(prompt, value.replace(' @run.js.bak', ' @run.js.bak now'), value.indexOf('.bak') + 8, scripts),
    'cp {{script:run}}.js {{script:run.js}}.bak now @run.js')
  assert.equal(editPrompt('dev@', 'dev@run.js', 10, scripts), 'dev@run.js')
  assert.equal(editPrompt('dev', 'dev@run.js', 10, scripts), 'dev@run.js')
})

test('editing a mention handles overlapping names, Unicode extensions and deletion', () => {
  const scripts = ['run.js', 'run', '巡检.mjs'].map(name => ({ name, content: 'ok' }))
  const text = 'node @run.js @run.备份 @run..js 执行@巡检.mjs。'
  let prompt = ''
  for (const char of text) {
    const next = displayPrompt(prompt) + char
    prompt = editPrompt(prompt, next, next.length, scripts)
  }
  assert.equal(prompt, 'node {{script:run.js}} @run.备份 @run..js 执行{{script:巡检.mjs}}。')
  assert.equal(editPrompt('{{script:run.js}}', '@run', 4, scripts), '{{script:run}}')
  assert.equal(editPrompt('{{script:run.js}}', '@ruXn.js', 4, scripts), '@ruXn.js')
  assert.equal(editPrompt('{{script:run.js}}', '', 0, scripts), '')
  assert.equal(mentionOptions('@run', 4, scripts), undefined)
  assert.equal(mentionOptions('dev@ru', 6, scripts), undefined)
  assert.deepEqual(mentionOptions('执行@巡', 4, scripts), { start: 2, matches: [scripts[2]] })
})

test('invalid filenames, ambiguous names and dangling script references cannot be saved', t => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'schedule-invalid-')))
  const store = new Store(directory, [])
  t.after(() => { store.close(); rmSync(directory, { recursive: true }) })
  const choice = { agent: 'pi', model: 'test' } as const
  const body = { name: 'Scripts', prompt: 'node {{script:run.js}}', enabled: false, timing: { kind: 'interval', hours: 1, anchor: 1 } }
  for (const names of [['../run.js'], ['a\\run.js'], ['.'], ['con.js'], ['run.js', 'RUN.js'], []]) {
    const scripts = names.map(name => ({ name, content: 'ok' }))
    assert.throws(() => saveSchedule(store, { ...body, scripts }, choice), /脚本/)
  }
  assert.equal(store.schedules().length, 0)
})
