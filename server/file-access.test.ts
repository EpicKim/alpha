import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { Store } from './store'
import { configureWindowsTerminal, sandboxUnavailable } from './command-sandbox'
import { managerTerminal } from './manager-terminal'
import { workspaceTools } from './agents-tools'
import { accessGrants, attachAccessGrantStore, decideFileAccess, fileQuestions, revokeAccessGrant, withFileAccess } from './file-access'

test('manager file decisions are bound to the operation, target, chat and pending invocation', async t => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'alpha-permission-')))
  t.after(() => rm(base, { recursive: true, force: true }))
  const cwd = join(base, 'workspace'), target = join(base, '.agents', 'skills')
  await Promise.all([mkdir(cwd), mkdir(target, { recursive: true })])
  await writeFile(join(target, 'sample.txt'), 'sample')
  const file = join(target, 'sample.txt')
  await writeFile(join(cwd, 'inside.txt'), 'inside')
  const [read, write] = workspaceTools(cwd)
  const chat = 'fixture-chat'
  const invoke = (tool = read, path = file, signal = AbortSignal.timeout(5000)) => withFileAccess(chat, 'turn', () => tool.execute('model-id', { path, content: 'new' }, signal))
  const pending = async (count = 1) => {
    for (let i = 0; i < 200 && fileQuestions(chat).length !== count; i++) await delay(5)
    assert.equal(fileQuestions(chat).length, count)
    return fileQuestions(chat)
  }
  await invoke(read, 'inside.txt')
  assert.deepEqual(fileQuestions(chat), [])
  await assert.rejects(read.execute('task', { path: file }), /outside the workspace/)
  const first = invoke()
  const [q] = await pending()
  assert.equal(q.target, file)
  for (const change of [{ operation: 'write_file' }, { target: cwd }, { requestId: 'other' }]) {
    assert.throws(() => decideFileAccess(chat, { ...q, ...change, choice: 'always' }), /失效/)
  }
  assert.throws(() => decideFileAccess('other', { ...q, choice: 'always' }), /失效/)
  decideFileAccess(chat, { ...q, choice: 'once' })
  assert.match(JSON.stringify(await first), /sample/)
  assert.throws(() => decideFileAccess(chat, { ...q, choice: 'once' }), /失效/)
  const second = invoke()
  const [again] = await pending()
  const third = invoke()
  const concurrentRead = invoke(read, join(target, 'sample.txt'))
  const concurrent = await pending(3)
  decideFileAccess(chat, { ...again, choice: 'deny' })
  await assert.rejects(second, /拒绝/)
  decideFileAccess(chat, { ...concurrent[1], choice: 'always' })
  await Promise.all([third, concurrentRead])
  await invoke(read, '../.agents/skills/sample.txt')
  assert.deepEqual(fileQuestions(chat), [])
  const nested = join(target, 'child', 'nested')
  await mkdir(nested, { recursive: true })
  await writeFile(join(nested, 'hello.txt'), 'hello')
  await invoke(read, join(nested, 'hello.txt'))
  const controller = new AbortController()
  const otherOp = invoke(read, target + '-other', controller.signal)
  const [toCancel] = await pending()
  controller.abort()
  await assert.rejects(otherOp, /取消/)
  assert.throws(() => decideFileAccess(chat, { ...toCancel, choice: 'always' }), /失效/)
  const update = invoke(write, join(target, 'sample.txt'))
  const [toWrite] = await pending()
  assert.equal(toWrite.directory, target)
  decideFileAccess(chat, { ...toWrite, choice: 'always' })
  await update
  await invoke(write, join(target, 'sibling.txt'))
  await invoke(write, join(nested, 'new.txt'))
  const anotherChat = withFileAccess('separate-chat', 'turn', () => read.execute('id', { path: join(nested, 'hello.txt') }))
  decideFileAccess('separate-chat', { ...fileQuestions('separate-chat')[0], choice: 'deny' })
  await assert.rejects(anotherChat, /拒绝/)
  await symlink(target, join(cwd, 'alias'), process.platform === 'win32' ? 'junction' : 'dir')
  await assert.rejects(invoke(read, 'alias/sample.txt'), /Symlinks/)
})

test('remembered directory grants survive a service restart and can be revoked', async t => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'alpha-grant-store-')))
  let store = new Store(directory, [])
  t.after(async () => {
    attachAccessGrantStore()
    try { store.close() } catch {}
    await rm(directory, { recursive: true, force: true })
  })
  attachAccessGrantStore(store)
  const cwd = join(directory, 'workspace')
  await mkdir(cwd)
  const target = join(directory, 'outside', 'file.txt')
  const pending = withFileAccess('persisted-chat', 'turn', () => {
    const write = workspaceTools(cwd).find(tool => tool.name === 'write_file')!
    return write.execute('id', { path: target, content: 'saved' })
  })
  for (let i = 0; i < 200 && fileQuestions('persisted-chat').length !== 1; i++) await delay(5)
  decideFileAccess('persisted-chat', { ...fileQuestions('persisted-chat')[0], choice: 'always' })
  await pending
  const [grant] = accessGrants().filter(item => item.chat === 'persisted-chat')
  assert.ok(grant)
  store.close()
  store = new Store(directory, [])
  attachAccessGrantStore(store)
  const [reloaded] = accessGrants().filter(item => item.chat === 'persisted-chat')
  assert.equal(reloaded.id, grant.id)
  assert.equal(reloaded.directory, grant.directory)
  assert.equal(reloaded.operation, 'write_file')
  revokeAccessGrant(grant.id)
  assert.deepEqual(accessGrants().filter(item => item.chat === 'persisted-chat'), [])
  assert.deepEqual(store.listAccessGrants(), [])
})

test('terminal executes only the approved command in the displayed directory and reports failures', async t => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'alpha-terminal-')))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const chat = 'terminal-fixture'
  const tool = managerTerminal(cwd)
  const run = (command: string) => withFileAccess(chat, 'request', () =>
    tool.execute('call', { command }, AbortSignal.timeout(5000)))
  const command = process.platform === 'win32' ? '(Get-Location).Path' : 'pwd'
  const first = run(command)
  const [question] = fileQuestions(chat)
  assert.equal(question.target, cwd)
  assert.equal(question.command, command)
  assert.throws(() => decideFileAccess(chat, { ...question, command: 'exit 9', choice: 'once' }), /失效/)
  decideFileAccess(chat, { ...question, choice: 'once' })
  if (sandboxUnavailable()) {
    await assert.rejects(first, { message: sandboxUnavailable() })
    return
  }
  assert.deepEqual((await first).content, [{ type: 'text', text: '退出码 0\n' + cwd }])
  const second = run(command)
  decideFileAccess(chat, { ...fileQuestions(chat)[0], choice: 'deny' })
  await assert.rejects(second, /拒绝/)
  const failure = run('echo diagnostic; exit 7')
  decideFileAccess(chat, { ...fileQuestions(chat)[0], choice: 'once' })
  await assert.rejects(failure, /退出码 7\ndiagnostic/)
})

test('terminal escalation is bound to the command, justification, and sandbox permission', async t => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'alpha-escalate-')))
  const cwd = join(base, 'workspace')
  const target = join(base, 'outside', 'nested')
  await mkdir(cwd)
  t.after(() => rm(base, { recursive: true, force: true }))
  const tool = managerTerminal(cwd)
  if (process.platform === 'win32') {
    configureWindowsTerminal(() => true)
    t.after(() => configureWindowsTerminal(() => false))
  }
  const chat = 'escalate-chat'
  await withFileAccess(chat, 'turn', async () => {
    await assert.rejects(tool.execute('id', {
      command: 'mkdir -p ' + JSON.stringify(target), sandbox_permissions: 'require_escalated',
    }), /justification/)
  })
  const pending = withFileAccess(chat, 'turn', () => tool.execute('id', {
    command: 'mkdir -p ' + JSON.stringify(target),
    sandbox_permissions: 'require_escalated',
    justification: '创建用户指定的工作区外目录',
  }))
  for (let i = 0; i < 200 && fileQuestions(chat).length !== 1; i++) await delay(5)
  const [question] = fileQuestions(chat)
  assert.equal(question.operation, 'run_terminal')
  assert.equal(question.sandboxPermissions, 'danger-full-access')
  assert.equal(question.justification, '创建用户指定的工作区外目录')
  assert.equal(question.command, 'mkdir -p ' + JSON.stringify(target))
  assert.throws(() => decideFileAccess(chat, { ...question, justification: '别的理由', choice: 'once' }), /失效/)
  decideFileAccess(chat, { ...question, choice: 'once' })
  await pending
  assert.ok(existsSync(target))
})

test('fresh permission defaults and explicit opt-outs survive initialization', async t => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'alpha-mode-')))
  const initial = new Store(directory, [])
  assert.equal(initial.permissionMode, 'yolo')
  assert.equal(initial.windowsHostTerminal, true)
  initial.setPermissionMode('ask')
  initial.setWindowsHostTerminal(false)
  initial.close()
  const store = new Store(directory, [])
  t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }) })
  assert.equal(store.permissionMode, 'ask')
  assert.equal(store.windowsHostTerminal, false)
})

test('permission mode applies to each new manager tool call', async t => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'alpha-mode-')))
  const store = new Store(directory, [])
  t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }) })
  const cwd = join(directory, 'workspace')
  await mkdir(cwd)
  const file = join(directory, 'outside.txt')
  await writeFile(file, 'outside')
  const [read] = workspaceTools(cwd)
  await withFileAccess('mode-chat', 'turn', async () => {
    await read.execute('id', { path: file })
    const command = managerTerminal(cwd).execute('id', { command: 'echo ok > ../outside.txt' })
    if (process.platform === 'win32' && sandboxUnavailable()) await assert.rejects(command, { message: sandboxUnavailable() })
    else {
      await command
      assert.match(await readFile(file, 'utf8'), /ok/)
    }
    assert.deepEqual(fileQuestions('mode-chat'), [])
    store.setPermissionMode('ask')
    assert.throws(() => store.setPermissionMode(null), /Ask/)
    const pending = read.execute('id', { path: file })
    decideFileAccess('mode-chat', { ...fileQuestions('mode-chat')[0], choice: 'deny' })
    await assert.rejects(pending, /拒绝/)
  }, () => store.permissionMode)
})
