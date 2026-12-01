import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Store } from './store'

test('web and desktop share persisted workspace history and reject stale edits', () => {
  const directory = mkdtempSync(join(tmpdir(), 'alpha-history-'))
  const web = new Store(directory, [])
  const desktop = new Store(directory, [])
  try {
    const initial = desktop.workspaceHistory
    assert.deepEqual(initial, { revision: 0, history: null })
    const project = realpathSync.native(mkdtempSync(join(directory, 'project-')))
    const missing = join(directory, 'deleted')
    const history = { current: project, paths: [project], trashedPaths: [] }
    assert.throws(() => web.saveWorkspaceHistory(0, { ...history, trashedPaths: [missing] }), { status: 400 })
    assert.throws(() => web.saveWorkspaceHistory(0, { current: '', paths: [missing] }), { status: 400 })
    const saved = web.saveWorkspaceHistory(0, history)
    assert.deepEqual(saved, { revision: 1, history })
    assert.deepEqual(desktop.workspaceHistory, saved)
    const removed = { current: '', paths: [], trashedPaths: [project] }
    rmSync(project, { recursive: true })
    assert.throws(() => desktop.saveWorkspaceHistory(initial.revision, removed), { status: 409 })
    assert.throws(() => desktop.saveWorkspaceHistory(saved.revision, {}), { status: 400 })
    assert.deepEqual(web.workspaceHistory, saved)
    const next = desktop.saveWorkspaceHistory(saved.revision, removed)
    assert.throws(() => desktop.saveWorkspaceHistory(next.revision, history), { status: 400 })
    const reopened = new Store(directory, [])
    try {
      assert.deepEqual(reopened.workspaceHistory, { revision: 2, history: removed })
      assert.deepEqual(web.workspaceHistory, next)
    } finally { reopened.close() }
  } finally {
    desktop.close()
    web.close()
    rmSync(directory, { recursive: true, force: true })
  }
})

test('purging trash deletes workspace files only with explicit opt-in', async () => {
  const { purgeWorkspaceTrash } = await import('./workspace-trash')
  const { existsSync, writeFileSync } = await import('node:fs')
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'alpha-purge-')))
  const store = new Store(mkdtempSync(join(root, 'store-')), [])
  try {
    const paths = [mkdtempSync(join(root, 'keep-')), mkdtempSync(join(root, 'delete-'))]
    for (const path of paths) writeFileSync(join(path, 'file'), 'test')
    store.saveWorkspaceHistory(0, { current: '', paths })
    assert.throws(() => purgeWorkspaceTrash(store, { paths, deleteDirectories: true }), { status: 409 })
    store.saveWorkspaceHistory(1, { current: '', paths: [], trashedPaths: paths })
    purgeWorkspaceTrash(store, { paths: [paths[0]], deleteDirectories: false })
    purgeWorkspaceTrash(store, { paths: [paths[1]], deleteDirectories: true })
    assert.ok(existsSync(join(paths[0], 'file')))
    assert.equal(existsSync(paths[1]), false)
    assert.deepEqual(store.workspaceHistory.history?.trashedPaths, [])
  } finally { store.close(); rmSync(root, { recursive: true, force: true }) }
})
