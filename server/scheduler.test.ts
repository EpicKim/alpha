import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import { chatScope, nextOccurrence, scheduleScope } from '../shared/schedule'
import { workspaceChats } from '../src/manager-workspaces'
import { replyLanguageKey } from '../shared/alpha-settings'
import { Manager } from './manager'
import { managerTurnChoice } from './manager-models'
import { TestRunner } from './runner-fixture'
import { deleteSchedule, pauseSchedule, saveSchedule, scheduleView } from './scheduler'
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
