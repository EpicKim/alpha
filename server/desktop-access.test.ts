import assert from 'node:assert/strict'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { FileAccessDialog } from '../src/FileAccessDialog'
import { accessGrants, attachAccessGrantStore, authorizeFile, authorizeTerminal, decideFileAccess, fileQuestions, requestDesktopAccess, revokeAccessGrant, withFileAccess } from './file-access'
import type { AccessGrant } from '../shared/file-access'

const app = 'com.example.Editor', provider = 'Example Model Service'
const alwaysApp = 'com.example.EditorAlways', sessionApp = 'com.example.EditorSession'

function memoryStore() {
  const items = new Map<string, AccessGrant>()
  return {
    items,
    listAccessGrants: () => [...items.values()],
    saveAccessGrant: (grant: AccessGrant) => { items.set(grant.id, grant) },
    deleteAccessGrant: (id: string) => { items.delete(id) },
  }
}

test('desktop consent shows the app, screenshot recipient and Codex-style choices, even in full access mode', async () => {
  const chat = 'desktop-disclosure'
  const request = () => requestDesktopAccess(app, provider, AbortSignal.timeout(5000))
  await assert.rejects(request, /alpha 对话/)
  await withFileAccess(chat, 'turn-1', async () => {
    const pending = request()
    const [q] = fileQuestions(chat)
    assert.equal(q.operation, 'desktop_access')
    assert.equal(q.target, app)
    assert.equal(q.provider, provider)
    assert.equal(q.requestId, 'turn-1')
    const dialog = renderToStaticMarkup(createElement(FileAccessDialog, { chat, question: q }))
    for (const text of [app, provider, '窗口截图', '必要时切到前台', '仅此一次', '本会话', '始终允许', '拒绝']) assert.ok(dialog.includes(text), text)
    assert.ok(!dialog.includes('仅本轮允许'))
    const allow = { ...q, choice: 'once' }
    for (const change of [{ provider: undefined }, { provider: 'other' }, { target: 'com.example.Other' }, { requestId: 'wrong-turn' }, { operation: 'run_terminal' }]) {
      assert.throws(() => decideFileAccess(chat, { ...allow, ...change }), /失效/)
    }
    assert.throws(() => decideFileAccess('wrong-chat', allow), /失效/)
    decideFileAccess(chat, allow)
    await pending
    assert.throws(() => decideFileAccess(chat, allow), /失效/)
    // A one-off approval is never reused, while a session approval is.
    const again = request()
    decideFileAccess(chat, { ...fileQuestions(chat)[0], choice: 'deny' })
    await assert.rejects(again, /拒绝/)
    const session = request()
    decideFileAccess(chat, { ...fileQuestions(chat)[0], choice: 'session' })
    await session
    await request()
    assert.deepEqual(fileQuestions(chat), [])
  }, () => 'yolo')
  await withFileAccess(chat, 'next-turn', async () => {
    await request()
    assert.deepEqual(fileQuestions(chat), [])
  })
  assert.ok(!accessGrants().some(grant => grant.chat === chat))
})

test('desktop consent uses the same choices for previously single-use apps', async t => {
  const chat = 'desktop-sensitive'
  attachAccessGrantStore()
  t.after(() => attachAccessGrantStore())
  await withFileAccess(chat, 'turn', async () => {
    const request = () => requestDesktopAccess('com.apple.systempreferences', provider, AbortSignal.timeout(5000))
    const pending = request()
    const [q] = fileQuestions(chat)
    const dialog = renderToStaticMarkup(createElement(FileAccessDialog, { chat, question: q }))
    for (const text of ['仅此一次', '本会话', '始终允许', '拒绝']) assert.ok(dialog.includes(text), text)
    assert.doesNotMatch(dialog, /仅支持单次授权/)
    decideFileAccess(chat, { ...q, choice: 'always' })
    await pending
    await request()
    assert.deepEqual(fileQuestions(chat), [])
  })
})

test('always desktop approval is persisted, reusable after restart and revocable', async t => {
  const chat = 'desktop-always'
  const store = memoryStore()
  attachAccessGrantStore(store)
  t.after(() => attachAccessGrantStore())
  const request = () => requestDesktopAccess(alwaysApp, provider, AbortSignal.timeout(5000))
  await withFileAccess(chat, 'turn', async () => {
    const pending = request()
    decideFileAccess(chat, { ...fileQuestions(chat)[0], choice: 'always' })
    await pending
    await request()
  })
  const [grant] = accessGrants().filter(item => item.chat === chat)
  assert.equal(grant.operation, 'desktop_access')
  assert.equal(grant.app, alwaysApp)
  assert.equal(grant.directory, alwaysApp)
  assert.deepEqual(store.listAccessGrants(), [grant])
  attachAccessGrantStore(store)
  await withFileAccess(chat, 'after-restart', async () => {
    await request()
    assert.deepEqual(fileQuestions(chat), [])
  })
  await withFileAccess('desktop-always-other', 'other-chat', async () => {
    await request()
    assert.deepEqual(fileQuestions('desktop-always-other'), [])
  })
  revokeAccessGrant(grant.id)
  assert.deepEqual(store.listAccessGrants(), [])
  await withFileAccess(chat, 'after-revoke', async () => {
    const pending = request()
    assert.equal(fileQuestions(chat).length, 1)
    decideFileAccess(chat, { ...fileQuestions(chat)[0], choice: 'deny' })
    await assert.rejects(pending, /拒绝/)
  })
})

test('session desktop approval does not survive a service restart', async t => {
  const chat = 'desktop-session'
  attachAccessGrantStore()
  t.after(() => attachAccessGrantStore())
  const request = () => requestDesktopAccess(sessionApp, provider, AbortSignal.timeout(5000))
  await withFileAccess(chat, 'turn', async () => {
    const pending = request()
    decideFileAccess(chat, { ...fileQuestions(chat)[0], choice: 'session' })
    await pending
    await request()
  })
  await withFileAccess('desktop-session-other', 'other-chat', async () => {
    await request()
    assert.deepEqual(fileQuestions('desktop-session-other'), [])
  })
  assert.ok(!accessGrants().some(grant => grant.chat === chat))
  attachAccessGrantStore()
  await withFileAccess(chat, 'after-restart', async () => {
    const pending = request()
    assert.equal(fileQuestions(chat).length, 1)
    decideFileAccess(chat, { ...fileQuestions(chat)[0], choice: 'deny' })
    await assert.rejects(pending, /拒绝/)
  })
})

test('session approval is limited to desktop apps', async () => {
  const chat = 'session-guard'
  const pending = withFileAccess(chat, 'turn', () => authorizeTerminal('/tmp', 'pwd'))
  const [q] = fileQuestions(chat)
  assert.throws(() => decideFileAccess(chat, { ...q, choice: 'session' }), /只有桌面应用/)
  decideFileAccess(chat, { ...q, choice: 'deny' })
  await assert.rejects(pending, /拒绝/)
})

test('remembering file and terminal grants cannot resolve or bypass desktop consent', async t => {
  const chat = 'desktop-grants'
  attachAccessGrantStore()
  t.after(() => { for (const grant of accessGrants()) if (grant.chat === chat) revokeAccessGrant(grant.id) })
  await withFileAccess(chat, 'turn', async () => {
    const request = () => requestDesktopAccess(app, provider, AbortSignal.timeout(5000))
    const desktop = request()
    const [q] = fileQuestions(chat)
    for (const ask of [() => authorizeFile('read_file', app), () => authorizeTerminal(app, 'pwd')]) {
      const pending = ask()
      const other = fileQuestions(chat).find(item => item.id !== q.id)!
      decideFileAccess(chat, { ...other, choice: 'always' })
      await pending
    }
    assert.deepEqual(fileQuestions(chat), [q])
    decideFileAccess(chat, { ...q, choice: 'once' })
    await desktop
    const again = request()
    decideFileAccess(chat, { ...fileQuestions(chat)[0], choice: 'deny' })
    await assert.rejects(again, /拒绝/)
  })
})

test('desktop consent fails closed on tool abort or manager turn end', async t => {
  const chat = 'desktop-cancel'
  attachAccessGrantStore()
  t.after(() => attachAccessGrantStore())
  const controller = new AbortController()
  const request = () => requestDesktopAccess(app, provider, controller.signal)
  await withFileAccess(chat, 'turn', async () => {
    const pending = request()
    const [q] = fileQuestions(chat)
    controller.abort()
    await assert.rejects(pending, /取消/)
    assert.throws(() => decideFileAccess(chat, { ...q, choice: 'once' }), /失效/)
    await assert.rejects(request, { name: 'AbortError' })
    assert.deepEqual(fileQuestions(chat), [])
  })
  let canceled!: Promise<void>
  await withFileAccess(chat, 'ending-turn', async () => {
    canceled = assert.rejects(requestDesktopAccess(app, provider, AbortSignal.timeout(5000)), /取消/)
    assert.equal(fileQuestions(chat).length, 1)
  })
  await canceled
  assert.deepEqual(fileQuestions(chat), [])
})

test('a remembered app grant cannot authorize full-screen access', async () => {
  const chat = 'desktop-focus'
  await withFileAccess(chat, 'turn', async () => {
    const grant = requestDesktopAccess(app, provider, AbortSignal.timeout(5000))
    const [pending] = fileQuestions(chat)
    if (pending) decideFileAccess(chat, { ...pending, choice: 'session' })
    await grant
    const ask = requestDesktopAccess('screen', provider, AbortSignal.timeout(5000), 'screen')
    const [q] = fileQuestions(chat)
    assert.equal(q.desktopScope, 'screen')
    const dialog = renderToStaticMarkup(createElement(FileAccessDialog, { chat, question: q }))
    assert.match(dialog, /仅截图一次/)
    assert.doesNotMatch(dialog, /始终允许|切到前台/)
    assert.throws(() => decideFileAccess(chat, { ...q, desktopScope: undefined, choice: 'once' }), /失效/)
    for (const choice of ['always', 'session']) assert.throws(() => decideFileAccess(chat, { ...q, choice }), /单次授权/)
    decideFileAccess(chat, { ...q, choice: 'once' })
    await ask
  })
})
