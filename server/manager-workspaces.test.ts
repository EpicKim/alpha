import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { decodeHistory, moveWorkspace, removeWorkspace, restoreWorkspace, selectWorkspace, withWorkspacePaths, workspaceChats, workspaceKey } from '../src/manager-workspaces'
import { Manager } from './manager'
import { TestRunner as Runner } from './runner-fixture'
import { Store } from './store'

test('current history deduplicates Windows aliases and retains same-name directories', () => {
  const a = 'C:\\one\\Project', b = 'C:\\two\\Project'
  const initial = decodeHistory({ current: '', paths: [a, 'c:/ONE/project/', b] })
  assert.deepEqual(initial, { current: '', paths: [a, b] })
  let state = selectWorkspace(initial, 'c:/one/project/')
  assert.equal(state.paths.length, 2)
  for (let n = 0; n < 7; n++) state = selectWorkspace(state, `D:\\workspace${n}`)
  assert.equal(state.paths.length, 9)
  assert.deepEqual(decodeHistory(state), state)
  assert.equal(removeWorkspace(state, b).current, state.current)
  assert.equal(removeWorkspace(state, state.current).current, '')
  assert.equal(workspaceKey('\\\\Server\\Share\\'), workspaceKey('//server/share'))
  assert.notEqual(workspaceKey('/opt/A'), workspaceKey('/opt/a'))
  assert.notEqual(workspaceKey('/'), workspaceKey(''))
})

test('selection keeps rail order and only folder agents can move into another slot', () => {
  const history = { current: '/A', paths: ['/A', '/B', '/C'] }
  const selected = selectWorkspace(history, '/B')
  assert.deepEqual(selected, { current: '/B', paths: history.paths })
  assert.deepEqual(selectWorkspace(selected, '/D').paths, ['/A', '/B', '/C', '/D'])
  const moved = moveWorkspace(selected, '/C', '/A')
  assert.deepEqual(moved, { current: '/B', paths: ['/C', '/A', '/B'] })
  assert.deepEqual(decodeHistory(moved), moved)
  const otherTab = withWorkspacePaths(history, moved.paths)
  assert.deepEqual(otherTab, { current: '/A', paths: ['/C', '/A', '/B'] })
  assert.deepEqual(selectWorkspace(otherTab, '/C').paths, moved.paths)
  assert.equal(withWorkspacePaths(otherTab, ['/B', '/C']).current, '')
  assert.deepEqual(moveWorkspace(moved, '/C', '/B'), selected)
  assert.equal(moveWorkspace(moved, '', '/A'), moved)
  assert.equal(moveWorkspace(moved, '/A', ''), moved)
})

test('A1, A2 and B1 retain messages, ids and legacy grouping through removal and database reopen', async t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'alpha-workspaces-')))
  const a = join(root, 'A'), b = join(root, 'B')
  mkdirSync(a); mkdirSync(b)
  writeFileSync(join(a, 'keep.txt'), 'original')
  function open() {
    const store = new Store(join(root, 'db'), [])
    const manager = new Manager(store, new Runner(store, async () => ''),
      async ({ messages }) => ({ kind: 'reply', text: 'reply ' + messages.at(-1)!.text }),
      async () => ({ agents: [], sources: [], selectedSource: null }))
    return { manager, store }
  }
  let service = open()
  t.after(() => { service.manager.shutdown(); service.store.close(); rmSync(root, { recursive: true, force: true }) })
  async function send(id: string, request: string, text: string, path: string) {
    service.manager.send(id, request, text, path)
    for (let i = 0; i < 200 && service.manager.get(id).status === 'pending'; i++) await delay(5)
    assert.equal(service.manager.get(id).status, 'ready')
  }
  const list = (path: string) => workspaceChats(service.manager.list(), path).map(item => item.id).sort()
  const text = (id: string) => service.manager.get(id).messages.map(item => item.text)
  await send('a1', 'first', 'A-first', a)
  await send('a2', 'second', 'A-second', a)
  await send('b1', 'third', 'B-only', b)
  assert.deepEqual(list(a), ['a1', 'a2'])
  assert.deepEqual(list(b), ['b1'])
  await send('a1', 'follow', 'A-follow', a)
  assert.deepEqual(text('b1'), ['B-only', 'reply B-only'])
  const old = service.manager.get('a1')
  // Legacy ownership is the final conversation path, even when messages used a different directory.
  service.store.saveChat({ ...old, id: 'moved', workspacePath: b })
  service.store.saveChat({ ...old, id: 'legacy', workspacePath: undefined })
  service.store.saveChat({ ...old, id: 'legacy-empty', workspacePath: '' })
  let state = selectWorkspace(selectWorkspace({ paths: [], current: '' }, b), a)
  service.manager.shutdown(); service.store.close()
  service = open()
  state = decodeHistory(state)
  assert.deepEqual(list(state.current), ['a1', 'a2'])
  assert.deepEqual(list(b), ['b1', 'moved'])
  state = removeWorkspace(state, a)
  assert.deepEqual(state, { current: '', paths: [b], trashedPaths: [a] })
  assert.deepEqual(list(state.current), ['legacy', 'legacy-empty'])
  assert.equal(readFileSync(join(a, 'keep.txt'), 'utf8'), 'original')
  state = selectWorkspace(restoreWorkspace(state, a), a)
  assert.deepEqual(state.trashedPaths, [])
  assert.deepEqual(list(state.current), ['a1', 'a2'])
  assert.deepEqual(service.manager.get('a1'), old)
  await send('a1', 'again', 'A-readded', a)
  assert.deepEqual(text('a1'), ['A-first', 'reply A-first', 'A-follow', 'reply A-follow', 'A-readded', 'reply A-readded'])
  assert.deepEqual(text('a2'), ['A-second', 'reply A-second'])
  assert.deepEqual(text('b1'), ['B-only', 'reply B-only'])
})
