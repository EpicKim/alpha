import assert from 'node:assert/strict'
import test from 'node:test'
import { removeWorkspace, selectWorkspace, type WorkspaceHistory } from '../src/manager-workspaces'
import { syncWorkspaceHistory } from '../src/workspace-history-sync'

test('workspace edits retain the other window’s default and retry against its latest changes', async t => {
  let history: WorkspaceHistory = { current: '/web', paths: ['/web', '/desktop'] }
  let revision = 1
  let conflict = true
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    if (init.method === 'POST') {
      if (conflict) {
        conflict = false
        history.paths.push('/new')
        revision++
        return Response.json({}, { status: 409 })
      }
      const body = JSON.parse(String(init.body))
      assert.equal(body.revision, revision)
      history = body.history
      revision++
    }
    return Response.json({ revision, history })
  })
  const { next, sharedPaths } = await syncWorkspaceHistory('/desktop', state => removeWorkspace(state, '/desktop'))
  assert.deepEqual(sharedPaths, ['/web', '/desktop', '/new'])
  assert.equal(next.current, '')
  assert.equal(history.current, '/web')
  assert.deepEqual(next.paths, ['/web', '/new'])
  await syncWorkspaceHistory('/new', state => selectWorkspace(state, '/new'), true)
  assert.equal(history.current, '/new')
})
