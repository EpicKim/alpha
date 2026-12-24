import assert from 'node:assert/strict'
import { validateToolArguments, type JsonObject } from '@earendil-works/pi-ai/compat'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Store } from './store'
import { alphaControlTool } from './alpha-control'

test('chat settings share the UI store, isolate Agent language and reject unsupported writes', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'alpha-control-'))
  const store = new Store(dir, [])
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }) })
  const workspace = join(dir, 'project')
  const call = async (args: JsonObject, path?: string) => {
    const tool = alphaControlTool(store, path, dir, () => assert.fail('unexpected workspace creation'))
    const raw = (tool.prepareArguments ? tool.prepareArguments(args) : args) as JsonObject
    const validated = validateToolArguments(tool, { type: 'toolCall', id: 'control', name: tool.name, arguments: raw })
    const { content } = await tool.execute('control', validated)
    assert.equal(content[0].type, 'text')
    return JSON.parse(content[0].text)
  }
  const list = async (path?: string) => Object.fromEntries((await call({ action: 'settings.list' }, path)).map((s: { key: string; value: unknown }) => [s.key, s.value]))
  const set = (key: string, value: unknown) => call({ action: 'settings.set', key, value } as JsonObject, workspace)
  store.saveClientPreferences({ 'alpha.user.avatar': 'private fixture' })
  assert.deepEqual(await list(), { displayLanguage: 'zh-CN', replyLanguage: 'auto', autoReview: false, autoCommitAfterGenerate: false, autoGenerateCommitMessage: true, autoPushAfterCommit: false })
  await set('displayLanguage', 'en')
  await set('replyLanguage', 'zh-CN')
  for (let i = 0; i < 2; i++) assert.deepEqual(await set('autoGenerateCommitMessage', false), { key: 'autoGenerateCommitMessage', value: false, scope: 'global' })
  assert.equal(store.clientPreferences['alpha.language'], 'en')
  assert.equal(store.clientPreferences['alpha.manager.autoGenerateCommitMessage'], 'false')
  assert.equal((await list(workspace)).replyLanguage, 'zh-CN')
  assert.equal((await list()).replyLanguage, 'auto')
  assert.equal((await list()).displayLanguage, 'en')
  store.saveClientPreferences({ 'alpha.language': 'zh-CN' })
  assert.equal((await list(workspace)).displayLanguage, 'zh-CN')
  const before = store.clientPreferences
  for (const [key, value] of [['displayLanguage', 'de'], ['autoReview', 'false'], ['autoReview', null], ['autoReview', 0], ['autoReview', 1], ['permissionMode', 'yolo'], ['alpha.user.avatar', 'new']] as const)
    await assert.rejects(set(key, value), /无效的设置/)
  assert.deepEqual(store.clientPreferences, before)
})

test('chat.create accepts only the current request and validates before handing off', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'alpha-control-chat-'))
  const store = new Store(dir, [])
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }) })
  let calls = 0
  const tool = alphaControlTool(store, undefined, dir, () => assert.fail('unexpected project'), () => {
    calls++
    return { chatId: 'new-chat', taskStarted: true }
  })
  for (const extra of [{ task: 'rewritten request' }, { name: 'project' }, { key: 'setting' }, { value: true }])
    await assert.rejects(tool.execute('invalid', { action: 'chat.create', ...extra }), /无需其他参数/)
  assert.equal(calls, 0)
  const args = validateToolArguments(tool, { type: 'toolCall', id: 'create', name: tool.name, arguments: { action: 'chat.create' } })
  const result = await tool.execute('create', args)
  assert.deepEqual(result.details, { chatId: 'new-chat', taskStarted: true })
  assert.equal(calls, 1)
})
