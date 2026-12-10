import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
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

test('renames the main database with committed settings still in the old WAL', t => {
  const directory = mkdtempSync(join(tmpdir(), 'alpha-db-name-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const old = join(directory, 'workflows.sqlite'), current = join(directory, 'chats.sqlite')
  execFileSync(process.execPath, ['-e', `
    const db = new (require('node:sqlite').DatabaseSync)(process.argv[1]);
    db.exec("PRAGMA journal_mode=WAL; CREATE TABLE settings(key TEXT PRIMARY KEY); INSERT INTO settings VALUES ('saved')");
    process.exit(0);
  `, old])
  assert.ok(statSync(old + '-wal').size > 0)
  writeFileSync(current, 'existing')
  assert.throws(() => new Store(directory, []), /同名目标文件/)
  assert.equal(readFileSync(current, 'utf8'), 'existing')
  rmSync(current)
  new Store(directory, []).close()
  assert.equal(existsSync(old), false)
  assert.equal(existsSync(old + '-wal'), false)
  const db = new DatabaseSync(current, { readOnly: true })
  try {
    assert.deepEqual(db.prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").all().map(row => row.name),
      ['manager_chats', 'manager_context_text', 'manager_model_steps'])
    assert.ok(flags(directory).includes('saved'))
  } finally { db.close() }
})

// Exit at the actual SQLite commit boundary, after the JSON files have been published.
function crashAtCommit(directory: string, phase: 'before' | 'after', setup: string, operation: string) {
  const child = spawnSync(process.execPath, ['--import', 'tsx', '-e', `
    const { DatabaseSync } = require('node:sqlite');
    const { Store } = require('./server/store.ts');
    const dir = process.argv[1];
    ${setup}
    const exec = DatabaseSync.prototype.exec;
    DatabaseSync.prototype.exec = function(sql) {
      if (sql === 'COMMIT' && process.argv[2] === 'before') process.exit(77);
      const result = exec.call(this, sql);
      if (sql === 'COMMIT') process.exit(77);
      return result;
    };
    ${operation}
  `, directory, phase], { encoding: 'utf8' })
  assert.equal(child.status, 77, child.stderr)
}

test('restart retries a migration interrupted after JSON publication', t => {
  const directory = mkdtempSync(join(tmpdir(), 'alpha-crash-migrate-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const old = new DatabaseSync(join(directory, 'workflows.sqlite'))
  old.exec("CREATE TABLE settings(key TEXT PRIMARY KEY); INSERT INTO settings VALUES ('seeded'), ('disabled-capability:alpha:memory')")
  old.close()
  crashAtCommit(directory, 'before', '', 'new Store(dir, [])')
  const store = new Store(directory, [])
  try {
    assert.equal(store.permissionMode, 'ask')
    assert.ok(flags(directory).includes('disabled-tool:memory'))
    assert.deepEqual(readdirSync(join(directory, 'file-transactions')), [])
  } finally { store.close() }
})

for (const phase of ['before', 'after'] as const) test(`recovers matching chat and workflow checkpoint after exit ${phase} commit`, t => {
  const directory = mkdtempSync(join(tmpdir(), 'alpha-crash-workflow-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const initial = new Store(directory, []), workflow = seedWorkflows[0]
  const at = new Date().toISOString()
  initial.createRun({ id: 'run', status: 'paused', startedAt: at, input: '', subagents: [], workflowId: workflow.id, workflowName: workflow.name }, workflow)
  initial.saveChat({ id: 'chat', status: 'ready', title: 'test', updatedAt: at,
    messages: [{ id: 'reply', role: 'assistant', text: '', runId: 'run', createdAt: at }] })
  initial.close()
  crashAtCommit(directory, phase, 'const store = new Store(dir, []);',
    "store.saveRun({ ...store.run('run'), status: 'succeeded', report: 'done', finishedAt: new Date().toISOString() });")
  const reopened = new Store(directory, [])
  try {
    assert.equal(reopened.hasRun('run'), phase === 'before')
    if (phase === 'before') assert.equal(reopened.run('run').status, 'paused')
    assert.equal(reopened.chat('chat')!.messages[0].workflowStatus, phase === 'before' ? undefined : 'succeeded')
    assert.deepEqual(readdirSync(join(directory, 'file-transactions')), [])
  } finally { reopened.close() }
})

test('invalid or missing settings cannot reset an existing Ask workspace to YOLO', t => {
  const directory = mkdtempSync(join(tmpdir(), 'alpha-ask-settings-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const store = new Store(directory, [])
  store.setPermissionMode('ask')
  store.close()
  const path = join(directory, 'alpha-settings.json'), saved = readFileSync(path)
  writeFileSync(path, 'null')
  assert.throws(() => new Store(directory, []), /格式无效/)
  rmSync(path)
  assert.throws(() => new Store(directory, []), /恢复/)
  writeFileSync(path, saved)
  const reopened = new Store(directory, [])
  try { assert.equal(reopened.permissionMode, 'ask') } finally { reopened.close() }
})

function flags(directory: string): string[] {
  return JSON.parse(readFileSync(join(directory, 'alpha-settings.json'), 'utf8'))
}

function legacyDatabase(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'alpha-migration-'))
  const initial = new Store(directory, [])
  initial.setPermissionMode('ask')
  initial.setWindowsHostTerminal(false)
  initial.close()
  const db = new DatabaseSync(join(directory, 'chats.sqlite'))
  db.exec(`CREATE TABLE workflows(id TEXT PRIMARY KEY, updated TEXT, body TEXT);
    CREATE TABLE runs(id TEXT PRIMARY KEY, started TEXT, status TEXT, owner INTEGER, body TEXT, workflow TEXT)`)
  db.exec("CREATE TABLE settings(key TEXT PRIMARY KEY); INSERT INTO settings VALUES ('seeded')")
  rmSync(join(directory, 'alpha-settings.json'))
  t.after(() => { if (db.isOpen) db.close(); rmSync(directory, { recursive: true, force: true }) })
  return { directory, db }
}

test('migrates schedules once into independent JSON files and rolls back failed writes', t => {
  const { directory, db } = legacyDatabase(t)
  const task = { id: 'codex-test', name: 'Nightly', prompt: 'Review changes', workspacePath: directory,
    enabled: true, modelChoice: { agent: 'pi' as const, model: 'test' }, nextRun: 1234,
    timing: { kind: 'interval' as const, hours: 12, anchor: 1234 } }
  db.exec('CREATE TABLE scheduled_tasks(id TEXT PRIMARY KEY, next_run INTEGER, body TEXT)')
  db.prepare('INSERT INTO scheduled_tasks VALUES (?,?,?)').run(task.id, task.nextRun, JSON.stringify(task))
  const path = join(directory, 'schedules', task.id + '.json')
  const store = new Store(directory, [])
  try {
    assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), task)
    assert.equal(db.prepare("SELECT name FROM sqlite_schema WHERE name IN ('scheduled_tasks','workflows','runs')").get(), undefined)
    assert.throws(() => store.transaction(() => { store.deleteSchedule(task.id); throw new Error('rollback') }), /rollback/)
    assert.deepEqual(store.schedule(task.id), task)
    writeFileSync(path, JSON.stringify({ ...task, prompt: 'Edited JSON' }))
    assert.equal(store.schedule(task.id)?.prompt, 'Edited JSON')
  } finally { store.close() }
  const reopened = new Store(directory, [])
  try {
    assert.deepEqual(reopened.dueScheduleIds(1234), [task.id])
    reopened.deleteSchedule(task.id)
    assert.equal(existsSync(path), false)
  } finally { reopened.close() }
})

test('isolates damaged schedule files during dispatch and rejects mismatched IDs on direct reads', t => {
  const { directory } = legacyDatabase(t)
  const store = new Store(directory, [])
  t.after(() => store.close())
  const task = { id: 'valid', name: 'Due', workspacePath: '', prompt: 'review', modelChoice: { model: 'test' },
    enabled: true, nextRun: 50, timing: { kind: 'interval' as const, anchor: 50, hours: 1 } }
  store.saveSchedule(task)
  const dir = join(directory, 'schedules')
  writeFileSync(join(dir, 'broken.json'), '{')
  writeFileSync(join(dir, 'wrong-id.json'), JSON.stringify(task))
  writeFileSync(join(dir, 'bad-time.json'), JSON.stringify({ ...task, id: 'bad-time', timing: { kind: 'interval', hours: 0 } }))
  const errors = t.mock.method(console, 'error', () => {})
  assert.deepEqual(store.dueScheduleIds(50), ['valid'])
  assert.equal(errors.mock.callCount(), 3)
  assert.deepEqual(store.schedules(), [task])
  assert.throws(() => store.schedules(true), /配置|执行时间|JSON|文件名/)
  assert.throws(() => store.schedule('wrong-id'), /ID 与文件名不一致/)
})

test('migration preserves the original table and files on a configuration conflict', t => {
  const { directory, db } = legacyDatabase(t)
  const task = { id: 'example', name: 'Task', prompt: 'original', workspacePath: '', modelChoice: { model: 'test' },
    enabled: true, nextRun: 1234, timing: { kind: 'interval', hours: 1, anchor: 1234 } }
  db.exec('CREATE TABLE scheduled_tasks(id TEXT PRIMARY KEY, next_run INTEGER, body TEXT)')
  db.prepare('INSERT INTO scheduled_tasks VALUES (?,?,?)').run(task.id, task.nextRun, JSON.stringify(task))
  const dir = join(directory, 'schedules'), path = join(dir, task.id + '.json')
  mkdirSync(dir)
  const edited = JSON.stringify({ ...task, prompt: 'edited on disk' })
  writeFileSync(path, edited)
  assert.throws(() => new Store(directory, []), /配置冲突/)
  assert.equal(readFileSync(path, 'utf8'), edited)
  assert.equal(db.prepare('SELECT body FROM scheduled_tasks').get()?.body, JSON.stringify(task))
  writeFileSync(path, JSON.stringify(Object.fromEntries(Object.entries(task).reverse())))
  const restarted = new Store(directory, [])
  try { assert.deepEqual(restarted.schedule(task.id), task) } finally { restarted.close() }
})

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
  assert.deepEqual(flags(directory).filter(key => key.startsWith('disabled-capability:')), keys)
})

test('merges disabled role capabilities into shared tool switches', t => {
  const { directory, db } = legacyDatabase(t)
  const insert = db.prepare('INSERT INTO settings (key) VALUES (?)')
  for (const key of ['alpha:memory', 'subagent:spawn', 'subagent:memory', 'alpha:alpha_control']) insert.run('disabled-capability:' + key)
  new Store(directory, []).close()
  assert.deepEqual(flags(directory).filter(key => key.startsWith('disabled-tool:')),
    ['disabled-tool:alpha_control', 'disabled-tool:memory', 'disabled-tool:spawn_agent'])
  assert.equal(flags(directory).find(key => key.startsWith('disabled-capability:')), undefined)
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

test('upgrades resumable workflow sessions from the old runs table', t => {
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
  const check = new DatabaseSync(join(directory, 'chats.sqlite'))
  assert.equal(check.prepare('SELECT body FROM workflows').get()?.body, body)
  assert.deepEqual(check.prepare('SELECT key FROM settings').all().map(row => row.key), ['seeded'])
  check.close()
})

test('global definitions use the current scope and completed runs are discarded', t => {
  const directory = mkdtempSync(join(tmpdir(), 'alpha-scopes-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  new Store(directory, []).close()
  const db = new DatabaseSync(join(directory, 'chats.sqlite'))
  db.exec('CREATE TABLE runs(id TEXT PRIMARY KEY, started TEXT, status TEXT, owner INTEGER, body TEXT, workflow TEXT)')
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
  assert.equal(reopened.hasRun(run.id), false)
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
  const db = new DatabaseSync(join(directory, 'chats.sqlite'), { readOnly: true })
  assert.equal(db.prepare("SELECT name FROM sqlite_schema WHERE name = 'workflows'").get(), undefined)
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
