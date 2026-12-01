import assert from 'node:assert/strict'
import test from 'node:test'
import { decodeHistory, deleteTrashedWorkspace, emptyWorkspaceTrash, removeWorkspace, restoreWorkspace, selectWorkspace, withWorkspacePaths, type WorkspaceHistory } from '../src/manager-workspaces'

const a = 'C:\\projects\\Alpha', b = 'C:\\other\\Alpha', c = 'C:\\projects\\Beta'
const initial: WorkspaceHistory = { current: a, paths: [a, b, c] }
const reload = (state: WorkspaceHistory) => decodeHistory(state)

test('removing the current agent persists trash, falls back to the default and restores without changing selection', () => {
  const removed = reload(removeWorkspace(initial, 'c:/PROJECTS/alpha/'))
  assert.deepEqual(removed.paths, [b, c])
  assert.equal(removed.current, '')
  assert.deepEqual(removed.trashedPaths, [a])
  const restored = reload(restoreWorkspace(removed, 'c:/projects/alpha'))
  assert.deepEqual(restored.paths, [b, c, a])
  assert.equal(restored.current, '')
  assert.deepEqual(restored.trashedPaths, [])
  assert.equal(restoreWorkspace(restored, a), restored)
  assert.equal(removeWorkspace(removed, a), removed)
  assert.equal(removeWorkspace(initial, ''), initial)
  assert.equal(removeWorkspace(initial, '/missing'), initial)
})

test('removing another agent preserves selection; re-adding a Windows alias restores only that agent', () => {
  const removed = removeWorkspace(removeWorkspace(initial, b), c)
  assert.equal(removed.current, a)
  assert.deepEqual(removed.trashedPaths, [c, b])
  const selected = reload(selectWorkspace(removed, 'c:/OTHER/alpha/'))
  assert.deepEqual(selected.paths, [a, 'c:/OTHER/alpha/'])
  assert.equal(selected.current, 'c:/OTHER/alpha/')
  assert.deepEqual(selected.trashedPaths, [c])
})

test('delete and empty affect only trash and preserve the active list through reload', () => {
  const removed = removeWorkspace(removeWorkspace(initial, a), b)
  const deleted = reload(deleteTrashedWorkspace(removed, 'c:/projects/ALPHA'))
  assert.deepEqual(deleted.trashedPaths, [b])
  assert.deepEqual(deleted.paths, [c])
  assert.equal(restoreWorkspace(deleted, a), deleted)
  const emptied = reload(emptyWorkspaceTrash(deleted))
  assert.deepEqual(emptied.trashedPaths, [])
  assert.deepEqual(emptied.paths, [c])
  assert.equal(restoreWorkspace(emptied, b), emptied)
  assert.deepEqual(emptyWorkspaceTrash(emptied), emptied)
  assert.deepEqual(deleteTrashedWorkspace(initial, a).paths, initial.paths)
})

test('decoding rejects invalid trash and deduplicates aliases across the rail and trash', () => {
  const decoded = decodeHistory({ current: b, paths: [a], trashedPaths: ['', 'c:/projects/alpha', b, 'c:/OTHER/alpha/', c] })
  assert.deepEqual(decoded, { current: '', paths: [a], trashedPaths: [b, c] })
  assert.deepEqual(decodeHistory({ current: '', paths: [], trashedPaths: [] }).trashedPaths, [])
})

test('shared history can sync trash-only changes without replacing the current tab selection', () => {
  const tab = { ...initial, current: c }
  const removed = removeWorkspace(initial, a)
  const synced = withWorkspacePaths({ ...reload(removed), current: tab.current }, removed.paths)
  assert.equal(synced.current, c)
  assert.deepEqual(synced.trashedPaths, [a])
  const deleted = deleteTrashedWorkspace(removed, a)
  const syncedDelete = withWorkspacePaths({ ...reload(deleted), current: synced.current }, deleted.paths)
  assert.equal(syncedDelete.current, c)
  assert.deepEqual(syncedDelete.paths, synced.paths)
  assert.deepEqual(syncedDelete.trashedPaths, [])
  const removedCurrent = removeWorkspace(deleted, c)
  assert.equal(withWorkspacePaths({ ...removedCurrent, current: c }, removedCurrent.paths).current, '')
})
