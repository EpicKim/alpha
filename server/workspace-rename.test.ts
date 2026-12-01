import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { Store } from './store'
import { renameWorkspace } from './workspace-rename'

function fixture(t: TestContext) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'alpha-rename-')))
  const source = join(root, 'project'), other = join(root, 'project-two'), target = join(root, '新名字')
  mkdirSync(source); mkdirSync(other)
  writeFileSync(join(source, 'keep.txt'), 'kept')
  const db = join(root, 'db'), store = new Store(db, [])
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }) })
  store.saveWorkspaceHistory(0, { current: source, paths: [source, other] })
  const rename = (name: string, workspacePath = source) => renameWorkspace(store, { workspacePath, name })
  return { source, other, target, store, db, rename }
}

test('renaming a project moves its actual directory and keeps its conversations and model history after reopen', t => {
  const { source, other, target, store, db, rename } = fixture(t)
  const at = new Date().toISOString()
  for (const path of [source, other]) store.saveChat({ id: path, title: 'chat', updatedAt: at, status: 'ready', workspacePath: path,
    messages: [{ id: 'm', role: 'user', text: source, createdAt: at, workspacePath: path }] })
  store.setWorkspaceChoice(source, { model: 'first' }); store.setWorkspaceChoice(other, { model: 'second' })
  store.saveModelStep(source, 'm', source, 'manager', 2, '[]')
  const renamed = rename('新名字')
  assert.equal(renamed.workspacePath, target)
  assert.equal(existsSync(source), false)
  assert.equal(readFileSync(join(target, 'keep.txt'), 'utf8'), 'kept')
  const reopened = new Store(db, [])
  try {
    assert.deepEqual(reopened.workspaceHistory, { revision: 2, history: { current: target, paths: [target, other] } })
    assert.equal(reopened.chat(source)?.workspacePath, target)
    assert.equal(reopened.chat(source)?.messages[0].workspacePath, target)
    assert.equal(reopened.chat(source)?.messages[0].text, source)
    assert.equal(reopened.chat(other)?.workspacePath, other)
    assert.deepEqual(reopened.workspaceChoice(target), { model: 'first' })
    assert.deepEqual(reopened.workspaceChoice(other), { model: 'second' })
    assert.ok(reopened.modelSteps(source, ['m'], target, 'manager', 10).steps.has('m'))
  } finally { reopened.close() }
})

test('invalid names, unlisted sources, existing targets and busy agents leave both sides untouched', t => {
  const { source, other, target, store, db, rename } = fixture(t)
  const snapshot = store.workspaceHistory
  for (const name of ['', '..', '../sibling', 'a/b', 'a\\b', 'x\0']) assert.throws(() => rename(name))
  assert.throws(() => rename('新名字', db)); assert.throws(() => rename('新名字', ''))
  assert.throws(() => rename('project-two'), { status: 409 })
  store.saveChat({ id: 'running', title: '', status: 'pending', workspacePath: source, messages: [], updatedAt: new Date().toISOString() })
  assert.throws(() => rename('新名字'), { status: 409 })
  assert.deepEqual(store.workspaceHistory, snapshot)
  assert.ok(existsSync(other)); assert.equal(existsSync(target), false)
  assert.equal(readFileSync(join(source, 'keep.txt'), 'utf8'), 'kept')
})

test('a failed database update leaves the original folder and history intact', t => {
  const { source, target, store, db, rename } = fixture(t)
  const snapshot = store.workspaceHistory
  const connection = new DatabaseSync(join(db, 'workflows.sqlite'))
  try {
    // SQLite REPLACE fires INSERT; cover UPDATE as well so the test is not tied to either style.
    for (const op of ['INSERT', 'UPDATE']) connection.exec(`CREATE TRIGGER fail_${op} BEFORE ${op} ON manager_preferences
      WHEN new.key = 'workspace-history' BEGIN SELECT RAISE(ABORT, 'test: write failed'); END`)
    assert.throws(() => rename('新名字'))
    assert.deepEqual(store.workspaceHistory, snapshot)
    assert.equal(existsSync(target), false)
    assert.equal(readFileSync(join(source, 'keep.txt'), 'utf8'), 'kept')
  } finally { connection.close() }
})

test('nested workspaces follow the move, including trash, without changing the selected agent', t => {
  const { source, target, other, store, rename } = fixture(t)
  const child = join(source, 'child'), archived = join(source, 'archive')
  mkdirSync(child); mkdirSync(archived)
  store.saveWorkspaceHistory(1, { paths: [other, child, archived, source], current: other })
  store.saveWorkspaceHistory(2, { paths: [other, child, source], current: other, trashedPaths: [archived] })
  const { history } = rename('新名字')
  assert.deepEqual(history, { current: other, paths: [other, join(target, 'child'), target], trashedPaths: [join(target, 'archive')] })
})
