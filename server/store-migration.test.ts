import assert from 'node:assert/strict'
import { cpSync, existsSync, readFileSync, readdirSync, statSync, writeFileSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import { seedWorkflows } from '../shared/seed'
import { alphaDirectory } from './paths'
import { Store } from './store'

test('always selects .alpha even when older data directories exist', t => {
  const parent = mkdtempSync(join(tmpdir(), 'alpha-data-'))
  t.after(() => rmSync(parent, { recursive: true, force: true }))
  assert.equal(alphaDirectory(parent), join(parent, '.alpha'))
  for (const name of ['.flowline', '.goat', '.wolf-pack']) mkdirSync(join(parent, name))
  assert.equal(alphaDirectory(parent), join(parent, '.alpha'))
})

function legacyDatabase(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'alpha-migration-'))
  const initial = new Store(directory, [])
  initial.setPermissionMode('ask')
  initial.setWindowsHostTerminal(false)
  initial.close()
  const db = new DatabaseSync(join(directory, 'workflows.sqlite'))
  db.exec("DELETE FROM settings WHERE key IN ('pi-sdk-v1', 'tool-errors-v1', 'browser-use-v1')")
  t.after(() => { if (db.isOpen) db.close(); rmSync(directory, { recursive: true, force: true }) })
  return { directory, db }
}

test('chat previews backfill existing rows and follow visible messages through stream checkpoints', t => {
  const { directory, db } = legacyDatabase(t)
  db.exec('ALTER TABLE manager_chats DROP COLUMN preview; ALTER TABLE manager_chats DROP COLUMN read_reply')
  const question = { id: 'request', role: 'user', text: 'follow\nup', createdAt: '' }
  const placeholder = { id: 'reply', role: 'assistant', text: '', createdAt: '' }
  const body = { id: 'chat', title: 'first topic', updatedAt: '', status: 'ready', messages: [question, placeholder] }
  db.prepare('INSERT INTO manager_chats (id, title, updated, status, body) VALUES (?, ?, ?, ?, ?)')
    .run(body.id, body.title, '', 'ready', JSON.stringify(body))
  db.close()
  const store = new Store(directory, [])
  try {
    const preview = () => store.chatSummaries()[0].preview
    assert.equal(preview(), 'follow up')
    assert.equal(store.chatSummaries()[0].unreadReplyId, undefined)
    const chat = store.chat(body.id)!
    const reply = chat.messages[1]
    reply.liveText = 'partial reply'
    store.saveChat(chat)
    assert.equal(preview(), 'partial reply')
    reply.text = 'complete reply'
    const permission = { ...reply, text: 'hidden prompt', fileAccess: {} }
    chat.messages.push(permission)
    store.updateChatTranscript(chat)
    assert.equal(preview(), 'complete reply')
    chat.messages.push({ ...chat.messages[0], text: '', attachments: [{ id: 'file', name: 'notes.txt', type: 'text/plain', size: 10 }] })
    store.saveChat(chat)
    assert.equal(preview(), 'notes.txt')
    assert.equal(store.chatSummaries()[0].title, body.title)
  } finally { store.close() }
})

test('opening a store leaves current tool settings authoritative', t => {
  const { directory, db } = legacyDatabase(t)
  const insert = db.prepare('INSERT INTO settings (key) VALUES (?)')
  const keys = ['disabled-capability:alpha:ego_browser', 'disabled-capability:node:spawn']
  for (const key of keys) insert.run(key)
  new Store(directory, []).close()
  assert.deepEqual(db.prepare("SELECT key FROM settings WHERE key GLOB 'disabled-capability:*' ORDER BY key").all().map(row => row.key), keys)
})

test('merges disabled role capabilities into shared tool switches', t => {
  const { directory, db } = legacyDatabase(t)
  const insert = db.prepare('INSERT INTO settings (key) VALUES (?)')
  for (const key of ['alpha:memory', 'subagent:spawn', 'subagent:memory', 'alpha:alpha_control']) insert.run('disabled-capability:' + key)
  new Store(directory, []).close()
  assert.deepEqual(db.prepare("SELECT key FROM settings WHERE key GLOB 'disabled-tool:*' ORDER BY key").all().map(row => row.key),
    ['disabled-tool:alpha_control', 'disabled-tool:memory', 'disabled-tool:spawn_agent'])
  assert.equal(db.prepare("SELECT key FROM settings WHERE key GLOB 'disabled-capability:*'").get(), undefined)
})

test('renames stored browser activities while preserving page targets and message text', t => {
  const { directory, db } = legacyDatabase(t)
  const tool = { id: 'capture', name: 'ego_browser', state: 'succeeded', target: 'p2' }
  const message = { role: 'assistant', text: 'ego_browser', activities: [{ tool }] }
  const insert = db.prepare("INSERT INTO manager_chats (id, title, updated, status, body) VALUES (?, '', '', 'ready', ?)")
  for (const id of ['first', 'second']) insert.run(id, JSON.stringify({ id, messages: [message] }))
  new Store(directory, []).close()
  for (const { body } of db.prepare('SELECT body FROM manager_chats').all()) {
    assert.deepEqual(JSON.parse(String(body)).messages, [
      { ...message, activities: [{ tool: { ...tool, name: 'browser_use' } }] },
    ])
  }
})

test('upgrades run snapshots and reports once, preserving history and resumable subagents', t => {
  const { directory, db } = legacyDatabase(t)
  const base = seedWorkflows[0]
  const agents = ['pi', 'codex', 'claude', 'a2a']
  const workflow = {
    ...base,
    subagents: agents.map((agent, i) => ({
      ...base.subagents[i % base.subagents.length],
      id: 'legacy-node-' + i,
      agent,
      agentAlias: 'Editor',
      ...(i === 1 && { model: 'gateway-model', reasoningEffort: 'high' }),
      ...(i === 3 && { a2aUrl: 'http://example.test/remote' }),
    })),
  }
  const run = {
    id: 'history', workflowId: workflow.id, workflowName: workflow.name, startedAt: base.updatedAt,
    input: 'question for codex', status: 'waiting',
    subagents: workflow.subagents.map(({ id, ...node }, i) => ({
      subagentId: id, ...node, status: ['succeeded', 'succeeded', 'failed', 'waiting'][i],
      ...(i === 1 && { output: 'Codex delivered this output.' }),
      ...(i === 3 && { questions: [{ id: 'q1', question: 'Continue?', remoteTaskId: 'remote' }] }),
    })),
  }
  db.prepare('INSERT INTO workflows VALUES (?, ?, ?)').run(workflow.id, workflow.updatedAt, JSON.stringify(workflow))
  db.prepare('INSERT INTO runs VALUES (?, ?, ?, ?, ?, ?)').run(
    run.id, run.startedAt, run.status, 0, JSON.stringify(run), JSON.stringify(workflow),
  )
  db.close()

  const expected = { ...workflow, subagents: workflow.subagents.map(({ a2aUrl: _, ...node }) => ({ ...node, agent: 'pi' })) }
  const first = new Store(directory, seedWorkflows)
  assert.deepEqual(first.workflows(), [])
  assert.deepEqual(first.runWorkflow(run.id), expected)
  const migrated = first.run(run.id)
  assert.deepEqual(migrated.subagents.map(node => node.agent), ['pi', 'pi', 'pi', 'pi'])
  assert.deepEqual(migrated.subagents.map(node => node.historicalAgent), [undefined, 'codex', 'claude', undefined])
  assert.equal(migrated.subagents[1].output, run.subagents[1].output)
  assert.deepEqual(migrated.subagents[3].questions, run.subagents[3].questions)
  assert.equal(migrated.input, run.input)
  first.close()

  const restarted = new Store(directory, seedWorkflows)
  assert.deepEqual(restarted.run(run.id), migrated)
  restarted.close()
})

test('rolls back both the data rewrite and version marker when an old snapshot is unreadable', t => {
  const { directory, db } = legacyDatabase(t)
  const body = JSON.stringify({ subagents: [{ agent: 'codex' }] })
  db.prepare('INSERT INTO workflows VALUES (?, ?, ?)').run('existing', '', body)
  db.prepare('INSERT INTO runs VALUES (?, ?, ?, ?, ?, ?)').run('r', '', 'succeeded', 0, body, '{')
  db.close()
  assert.throws(() => new Store(directory, []))
  const check = new DatabaseSync(join(directory, 'workflows.sqlite'))
  assert.equal(check.prepare('SELECT body FROM workflows').get()?.body, body)
  assert.deepEqual(check.prepare('SELECT key FROM settings').all().map(row => row.key), ['seeded'])
  check.close()
})

test('global definitions use the current scope while completed runs retain their original snapshot', t => {
  const directory = mkdtempSync(join(tmpdir(), 'alpha-scopes-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  new Store(directory, []).close()
  const db = new DatabaseSync(join(directory, 'workflows.sqlite'))
  const base = seedWorkflows[0]
  const original = { ...base, workspacePath: 'C:\\obsolete\\project', subagents: base.subagents.map(node => ({ ...node, agentAlias: '代码审查员' })) }
  const legacy = JSON.stringify(original)
  mkdirSync(join(directory, 'workflows'))
  writeFileSync(join(directory, 'workflows', base.name + '.json'), legacy)
  const run = { id: 'legacy-run', workflowId: base.id, status: 'succeeded' }
  db.prepare('INSERT INTO runs VALUES (?, ?, ?, ?, ?, ?)').run(run.id, '', run.status, 0, JSON.stringify(run), legacy)
  db.close()
  const store = new Store(directory, [])
  const { workspacePath: _stale, ...global } = original
  assert.deepEqual(store.workflow(base.id), global)
  const subagents = original.subagents.map((node, i) => i ? node : { ...node, agentAlias: '审查员' })
  const edited = store.update({ ...original, subagents, workspacePath: undefined })
  assert.deepEqual(edited, { ...global, subagents, updatedAt: edited.updatedAt })
  store.close()
  const reopened = new Store(directory, [])
  assert.deepEqual(reopened.workflow(base.id), edited)
  assert.deepEqual(reopened.runWorkflow(run.id), original)
  assert.deepEqual(reopened.run(run.id), run)
  reopened.delete(base.id)
  assert.deepEqual(reopened.workflows(), [])
  reopened.close()
})

test('project definitions travel with a checkout, reopen, update and delete by ID', t => {
  const directory = mkdtempSync(join(tmpdir(), 'alpha-project-store-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const project = realpathSync.native(mkdtempSync(join(directory, 'checkout-')))
  let store = new Store(directory, [])
  const draft = seedWorkflows[0]
  const portable = store.create({ ...draft, workspacePath: project })
  assert.equal(portable.workspacePath, undefined)
  const saved = store.create({ ...draft, id: 'release' }, project)
  store.close()
  const db = new DatabaseSync(join(directory, 'workflows.sqlite'), { readOnly: true })
  assert.deepEqual(JSON.parse(String(db.prepare('SELECT body FROM workflows WHERE id = ?').get(saved.id)?.body)), { project })
  db.close()
  store = new Store(directory, [])
  assert.deepEqual(store.workflows(), [portable, saved])
  const updated = store.update({ ...saved, name: 'release v2', workspacePath: undefined })
  assert.equal(updated.workspacePath, project)
  assert.throws(() => store.update(saved), /已修改/)
  const other = new Store(join(directory, 'other-installation'), [])
  other.discoverProject(project)
  assert.deepEqual(other.workflows(), [updated])
  other.delete(saved.id)
  assert.deepEqual(store.workflows(), [portable])
  other.close()
  store.close()
})

test('copied project workflows remain selectable and editable in their own checkout', t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'alpha-catalog-')))
  const first = mkdtempSync(join(root, 'first-'))
  const second = mkdtempSync(join(root, 'second-'))
  const store = new Store(join(root, 'data'), [])
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }) })
  const shared = store.create(seedWorkflows[0])
  const original = store.create({ ...shared, id: 'chapter' }, first)
  cpSync(alphaDirectory(first), alphaDirectory(second), { recursive: true })
  store.discoverProject(second)
  const [common, copy] = store.workflows(second)
  assert.deepEqual(common, shared)
  assert.notEqual(copy.id, original.id)
  assert.equal(copy.workspacePath, second)
  const edited = store.update({ ...copy, name: '新章节' })
  assert.deepEqual(store.workflows(first), [shared, original])
  store.delete(original.id)
  store.discoverProject(second)
  assert.deepEqual(store.workflows(second), [shared, edited])
  assert.deepEqual(store.workflows(''), [shared])
})


test('renaming a copied checkout preserves its workflow alias across repeated discovery', t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'alpha-renamed-checkout-')))
  const first = join(root, 'original'), copy = join(root, 'copy'), renamed = join(root, 'renamed')
  mkdirSync(first)
  const store = new Store(join(root, 'data'), [])
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }) })
  const original = store.create(seedWorkflows[0], first)
  cpSync(first, copy, { recursive: true })
  store.discoverProject(copy)
  const [alias] = store.workflows(copy)
  assert.notEqual(alias.id, original.id)
  store.saveWorkspaceHistory(0, { paths: [first, copy], current: copy })
  renameSync(copy, renamed)
  store.renameWorkspace(copy, renamed)
  for (let i = 0; i < 2; i++) {
    store.discoverProject(renamed)
    assert.deepEqual(store.workflows(renamed), [{ ...alias, workspacePath: renamed }])
  }
  assert.deepEqual(store.workflows(copy), [])
  const edited = store.update({ ...store.workflow(alias.id, renamed), name: 'Edited copy' })
  assert.deepEqual(store.workflows(renamed), [edited])
  assert.deepEqual(store.workflows(first), [original])
})

test('ignores obsolete catalogs and updates only the affected named file', t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'alpha-named-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = join(root, 'checkout')
  const data = join(root, 'data')
  for (const directory of [data, alphaDirectory(project)]) {
    const target = join(directory, 'workflows')
    mkdirSync(target, { recursive: true })
    const base = seedWorkflows[0]
    const saved = { ...base, name: '发布' }
    const copy = { ...saved, id: 'duplicate-name' }
    writeFileSync(join(directory, directory === data ? 'workflows.json' : 'project-workflows.json'), 'obsolete catalog')
    const store = new Store(directory === data ? data : join(root, 'catalog'), [])
    try {
      const workspace = directory === data ? undefined : project
      if (workspace) {
        writeFileSync(join(directory, 'project-workflows.sqlite'), 'obsolete catalog')
        store.discoverProject(workspace)
      }
      assert.deepEqual(store.workflows(), [])
      store.create(saved, workspace)
      store.create(copy, workspace)
      const files = () => readdirSync(target).sort()
      const pair = files()
      assert.equal(pair.length, 2)
      assert.ok(pair.includes('发布.json'))
      const duplicate = pair.find(name => name !== '发布.json')!
      assert.match(duplicate, /^发布-[a-f0-9]{8}\.json$/)
      const other = join(target, duplicate)
      const before = statSync(other, { bigint: true })
      const renamed = store.update({ ...store.workflow(base.id), name: '../A:NUL?' })
      assert.equal(files().length, 2)
      assert.equal(existsSync(join(target, '发布.json')), false)
      const path = files().find(name => name !== duplicate)!
      assert.equal(JSON.parse(readFileSync(join(target, path), 'utf8')).id, renamed.id)
      assert.equal(statSync(other, { bigint: true }).ino, before.ino)
      assert.equal(statSync(other, { bigint: true }).mtimeNs, before.mtimeNs)
      store.delete(copy.id)
      assert.deepEqual(files(), [path])
      const reserved = store.update({ ...renamed, name: 'CON' })
      assert.deepEqual(files(), ['_CON.json'])
      assert.equal(reserved.name, 'CON')
      assert.equal(store.workflows().length, 1)
    } finally { store.close() }
  }
})


test('keeps global and project definitions separate when the workspace contains the global store', t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'alpha-home-project-')))
  const store = new Store(alphaDirectory(root), [seedWorkflows[0]])
  t.after(() => store.close())
  const local = store.create({ ...seedWorkflows[0], id: 'local' }, root)
  store.discoverProject(root)
  assert.deepEqual(store.workflows(), [seedWorkflows[0], local])
  assert.deepEqual(store.workflows(''), [seedWorkflows[0]])
  const other = new Store(join(root, 'other'), [])
  t.after(() => { other.close(); rmSync(root, { recursive: true, force: true }) })
  other.discoverProject(root)
  assert.deepEqual(other.workflows(), [local])
})
