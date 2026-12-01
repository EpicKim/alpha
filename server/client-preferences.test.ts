import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { getPreference, initializePreferences, setPreference } from '../src/client-preferences'
import { Store } from './store'

test('initialization loads shared preferences without accessing browser storage', async t => {
  const key = 'alpha.user-avatar'
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  let storageAccesses = 0
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, get() {
    storageAccesses++
    return { [key]: 'legacy', getItem: (id: string) => id === key ? 'legacy' : null }
  } })
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'localStorage', original)
    else Reflect.deleteProperty(globalThis, 'localStorage')
  })
  const fetch = t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, '/api/client-preferences')
    assert.equal(init.method, 'GET')
    return Response.json({ [key]: 'shared' })
  })
  await initializePreferences()
  assert.equal(fetch.mock.callCount(), 1)
  assert.equal(getPreference(key), 'shared')
  assert.equal(storageAccesses, 0)
})

test('clients share preference updates and deletions across restarts', () => {
  const directory = mkdtempSync(join(tmpdir(), 'alpha-prefs-'))
  const web = new Store(directory, [])
  const desktop = new Store(directory, [])
  try {
    web.saveClientPreferences({ 'alpha.panel': 'open', 'alpha.width': '200', 'alpha.sidebar': '' })
    const expected = { 'alpha.width': '300', 'alpha.sidebar': '' }
    assert.deepEqual(desktop.saveClientPreferences({ 'alpha.panel': null, 'alpha.width': '300' }), expected)
    assert.deepEqual(web.clientPreferences, expected)
    assert.throws(() => web.saveClientPreferences({ 'alpha.width': '400', 'other': 'invalid' }), { status: 400 })
    assert.throws(() => web.saveClientPreferences({ 'alpha.width': 400 }), { status: 400 })
    const reopened = new Store(directory, [])
    try {
      assert.deepEqual(reopened.clientPreferences, expected)
      assert.deepEqual(reopened.saveClientPreferences({ 'alpha.panel': 'closed' }), { ...expected, 'alpha.panel': 'closed' })
    } finally { reopened.close() }
  } finally {
    desktop.close()
    web.close()
    rmSync(directory, { recursive: true, force: true })
  }
})

test('pending toggles survive navigation reads and earlier save responses', async t => {
  const key = 'alpha.manager.panel.directory'
  const replies: Array<(value: Response) => void> = []
  t.mock.method(globalThis, 'fetch', () => new Promise<Response>(resolve => replies.push(resolve)))
  const opened = setPreference(key, 'open')
  assert.equal(getPreference(key), 'open')
  await new Promise(resolve => setImmediate(resolve))
  const closed = setPreference(key, null)
  assert.equal(getPreference(key), null)
  replies.shift()!(Response.json({ [key]: 'open' }))
  await opened
  assert.equal(getPreference(key), null)
  await new Promise(resolve => setImmediate(resolve))
  replies.shift()!(Response.json({}))
  await closed
  assert.equal(getPreference(key), null)
})


test('failed preference saves restore the last confirmed value', async t => {
  const key = 'alpha.manager.panel.history'
  t.mock.method(globalThis, 'fetch', async () => Response.json({ [key]: 'open' }))
  await initializePreferences()
  t.mock.restoreAll()
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('offline') })
  const saved = setPreference(key, null)
  assert.equal(getPreference(key), null)
  await assert.rejects(saved, /offline/)
  assert.equal(getPreference(key), 'open')
})
