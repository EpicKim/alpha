import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import type { TerminalJob } from '../shared/terminal'
import { accessGrants, authorizeFile, decideFileAccess, fileQuestions, revokeAccessGrant, withFileAccess } from './file-access'
import { configureWindowsTerminal, sandboxUnavailable } from './command-sandbox'
import { managerTerminal, terminalModel } from './manager-terminal'
import { stopTerminalJob, terminalLog, terminalJobs, shutdownTerminals } from './terminal-jobs'

test('revoking a directory grant asks again for its descendants', async () => {
  const chat = 'revoke-test', target = join(tmpdir(), 'grants')
  const invoke = (dir: string) => withFileAccess(chat, 'turn', () => authorizeFile('read_file', join(dir, 'file.txt')))
  const pending = invoke(target)
  decideFileAccess(chat, { ...fileQuestions(chat)[0], choice: 'always' })
  await pending
  await invoke(join(target, 'child'))
  const grant = accessGrants().find(item => item.chat === chat)!
  assert.equal(grant.directory, target)
  revokeAccessGrant(grant.id)
  const after = invoke(join(target, 'child'))
  decideFileAccess(chat, { ...fileQuestions(chat)[0], choice: 'deny' })
  await assert.rejects(after, /拒绝/)
})

test('Windows host PowerShell honors permission choices and manages a local test listener', { skip: process.platform !== 'win32' }, async t => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'alpha-win-terminal-')))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const chat = 'win-terminal', tool = managerTerminal(cwd)
  const run = (command: string, mode: 'ask' | 'yolo' = 'yolo', background = false, signal?: AbortSignal) =>
    withFileAccess(chat, 'turn', () => tool.execute('call', { command, background }, signal), () => mode)

  const write = 'Set-Content -LiteralPath sentinel.txt -Value test'
  const disabled = sandboxUnavailable()
  assert.ok(disabled)
  assert.ok(disabled.endsWith('[打开权限设置](#settings/permissions)'))
  await assert.rejects(run(write), { message: disabled })
  assert.ok(!existsSync(join(cwd, 'sentinel.txt')))
  configureWindowsTerminal(() => true)
  t.after(() => configureWindowsTerminal(() => false))
  const denied = run(write, 'ask')
  decideFileAccess(chat, { ...fileQuestions(chat)[0], choice: 'deny' })
  await assert.rejects(denied, /拒绝/)
  assert.ok(!existsSync(join(cwd, 'sentinel.txt')))

  const where = await run("(Get-Location).Path; Write-Output '终端就绪'")
  assert.ok((where.content[0] as { text: string }).text.includes(cwd))
  assert.match((where.content[0] as { text: string }).text, /终端就绪/)
  await assert.rejects(run('exit 23'), /退出码 23\b/)

  const fixture = join(cwd, 'listener.cjs')
  await writeFile(fixture, [
    "const server = require('node:net').createServer()",
    "server.listen(0, '127.0.0.1', () => {",
    "  if (process.send) process.send(server.address().port)",
    "  else console.log('ready ' + process.pid)",
    "})",
    "setTimeout(() => server.close(), 30_000).unref()",
  ].join('\n'))
  const listener = fork(fixture, { cwd, execArgv: [], silent: true })
  const closed = once(listener, 'exit')
  t.after(() => { if (listener.exitCode === null && listener.signalCode === null) listener.kill() })
  const [port] = await once(listener, 'message', { signal: AbortSignal.timeout(10_000) })
  assert.ok(Number.isInteger(port) && port > 0 && listener.pid)
  const manage = [
    `$owner = (Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction Stop).OwningProcess`,
    `if ($owner -ne ${listener.pid}) { throw 'Unexpected process' }`,
    'Stop-Process -Id $owner -Force -ErrorAction Stop',
    'Write-Output $owner',
  ].join('; ')
  const approved = run(manage, 'ask')
  decideFileAccess(chat, { ...fileQuestions(chat)[0], choice: 'once' })
  const result = await approved
  assert.equal((result.content[0] as { text: string }).text.trim().split(/\r?\n/).at(-1), String(listener.pid))
  await closed

  const controller = new AbortController()
  const pending = run("Set-Content -LiteralPath active.txt -Value ready; Start-Sleep -Seconds 60", 'yolo', false, controller.signal)
  try {
    for (let i = 0; i < 300 && !existsSync(join(cwd, 'active.txt')); i++) await delay(25)
    assert.ok(existsSync(join(cwd, 'active.txt')))
    controller.abort(new Error('cancelled test'))
    await assert.rejects(pending, /cancelled test/)
  } finally { controller.abort(); await pending.catch(() => {}) }

  const background = await run('node listener.cjs', 'yolo', true)
  const { id } = JSON.parse((background.content[0] as { text: string }).text) as TerminalJob
  let workerPid: number
  try {
    for (let i = 0; i < 300 && !terminalLog(chat, id).output.includes('ready'); i++) await delay(25)
    const ready = /ready (\d+)/.exec(terminalLog(chat, id).output)
    assert.ok(ready, terminalLog(chat, id).output)
    workerPid = Number(ready[1])
  } finally { await stopTerminalJob(chat, id) }
  assert.equal(terminalLog(chat, id).state, 'stopped')
  assert.throws(() => process.kill(workerPid, 0), { code: 'ESRCH' })
})

test('foreground cancellation cleans scratch and split UTF-8 stays readable across polls', async t => {
  if (sandboxUnavailable()) return t.skip(sandboxUnavailable())
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'alpha-stream-')))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const chat = 'cancel-and-log', tool = managerTerminal(cwd)
  const run = (command: string, background: boolean, signal?: AbortSignal) => withFileAccess(chat, 'turn', () =>
    tool.execute('id', { command, background }, signal), () => 'yolo')
  const cancel = new AbortController()
  const scratchFile = join(cwd, 'scratch.txt')
  const pending = run('printf "%s" "$TMPDIR" > scratch.txt && exec sleep 60', false, cancel.signal)
  try {
    for (let i = 0; i < 200 && !existsSync(scratchFile); i++) await delay(20)
    const scratch = await readFile(scratchFile, 'utf8')
    cancel.abort(new Error('cancelled test'))
    await assert.rejects(pending, /cancelled test/)
    assert.ok(!existsSync(scratch))
  } finally { cancel.abort(); await pending.catch(() => {}) }

  await writeFile(join(cwd, 'log.cjs'), [
    "const bytes = Buffer.from('中')",
    "process.stdout.write(bytes.subarray(0, 1))",
    "process.stderr.write('marker')",
    "const fs = require('node:fs')",
    "let step = 1",
    "const timer = setInterval(() => {",
    "  if (step === 1 && fs.existsSync('complete-character')) { process.stdout.write(bytes.subarray(1)); step++ }",
    "  if (step === 2 && fs.existsSync('truncate-log')) { process.stdout.write('界'.repeat(12000)); clearInterval(timer) }",
    "}, 10)",
  ].join('\n'))
  const first = await run('exec node log.cjs', true)
  const { id } = JSON.parse((first.content[0] as { text: string }).text) as TerminalJob
  t.after(() => stopTerminalJob(chat, id))
  for (let i = 0; i < 100 && !terminalLog(chat, id).output.includes('marker'); i++) await delay(10)
  const log = terminalLog(chat, id)
  assert.equal(log.output, 'marker')
  await writeFile(join(cwd, 'complete-character'), '')
  for (let i = 0; i < 100 && !terminalLog(chat, id, log.nextOffset).output; i++) await delay(10)
  assert.equal(terminalLog(chat, id, log.nextOffset).output, '中')
  await writeFile(join(cwd, 'truncate-log'), '')
  for (let i = 0; i < 100 && terminalLog(chat, id).state === 'running'; i++) await delay(10)
  const tail = terminalLog(chat, id)
  assert.ok(tail.truncated)
  assert.match(tail.output, /^界+$/)
})

test('terminal model environment follows its session and isolates concurrent callers', async t => {
  if (sandboxUnavailable()) return t.skip(sandboxUnavailable())
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'alpha-model-env-')))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const tool = managerTerminal(cwd)
  const command = process.platform === 'win32'
    ? 'Write-Output "$env:ALPHA_MODEL|$env:ALPHA_PROVIDER"'
    : 'printf "%s|%s" "$ALPHA_MODEL" "$ALPHA_PROVIDER"'
  const run = () => withFileAccess('model-env', 'turn', () => tool.execute('id', { command }), () => 'yolo')
  const text = (result: Awaited<ReturnType<typeof run>>) => (result.content[0] as { text: string }).text
  let model = { id: 'first', provider: 'provider-a' }
  await terminalModel.run(() => model, async () => {
    assert.match(text(await run()), /first\|provider-a/)
    model = { id: 'second', provider: 'provider-b' }
    const [parent, child] = await Promise.all([
      run(),
      terminalModel.run(() => ({ id: 'child', provider: 'provider-c' }), run),
    ])
    assert.match(text(parent), /second\|provider-b/)
    assert.match(text(child), /child\|provider-c/)
  })
  assert.equal(text(await run()).trim(), '退出码 0\n|')
})

test('terminal writes stay inside the workspace or approved directories; long jobs survive their turn, expose logs, and stop', async t => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'alpha-job-')))
  const cwd = join(base, 'workspace')
  await mkdir(cwd)
  t.after(async () => {
    for (const grant of accessGrants()) if (grant.chat === 'job-chat') revokeAccessGrant(grant.id)
    await rm(base, { recursive: true, force: true })
  })
  const chat = 'job-chat'
  const tool = managerTerminal(cwd)
  const run = (command: string, background = false, extra: Record<string, unknown> = {}) => {
    const pending = withFileAccess(chat, 'turn', () => tool.execute('call', { command, background, ...extra }))
    decideFileAccess(chat, { ...fileQuestions(chat)[0], choice: 'once' })
    return pending
  }
  if (sandboxUnavailable()) {
    await assert.rejects(run('echo forbidden > output.txt'), { message: sandboxUnavailable() })
    assert.ok(!existsSync(join(cwd, 'output.txt')))
    return
  }
  // A dummy control listener exercises only the network boundary, with no application API.
  const control = createServer(socket => socket.end())
  control.listen(0, '127.0.0.1')
  await once(control, 'listening')
  const addr = control.address()
  assert.ok(addr && typeof addr === 'object')
  t.after(() => control.close())
  const previousPort = process.env.PORT
  process.env.PORT = String(addr.port)
  try {
    await writeFile(join(cwd, 'check-network.cjs'), [
      "const client = require('node:net').connect(Number(process.argv[2]), '127.0.0.1')",
      "client.on('connect', () => { console.log('connected'); client.end() })",
      "client.on('error', err => console.log(err.code))",
    ].join('\n'))
    const check = await run('node check-network.cjs ' + addr.port)
    assert.match((check.content[0] as { text: string }).text,
      process.platform === 'darwin' ? /EPERM|EACCES/ : /ECONNREFUSED|ENETUNREACH/)
  } finally {
    if (previousPort === undefined) delete process.env.PORT
    else process.env.PORT = previousPort
  }
  await run('printf yes > inside.txt')
  assert.equal(await readFile(join(cwd, 'inside.txt'), 'utf8'), 'yes')
  await writeFile(join(base, 'outside.txt'), 'original')
  await symlink(join(base, 'outside.txt'), join(cwd, 'alias'))
  await assert.rejects(run('printf changed > alias'), /退出码/)
  const ask = withFileAccess(chat, 'ask', () => tool.execute('call', { command: 'printf changed > ../outside.txt' }))
  decideFileAccess(chat, { ...fileQuestions(chat)[0], choice: 'once' })
  await assert.rejects(ask, /require_escalated/)
  const escalatedDir = join(base, 'escalated', 'nested')
  const escalated = await run('mkdir -p ' + JSON.stringify(escalatedDir) + ' && printf escalated > ' + JSON.stringify(join(escalatedDir, 'ok.txt')), false, {
    sandbox_permissions: 'require_escalated', justification: '创建用户指定的工作区外目录',
  })
  assert.match((escalated.content[0] as { text: string }).text, /退出码 0/)
  assert.equal(await readFile(join(escalatedDir, 'ok.txt'), 'utf8'), 'escalated')
  const granted = join(base, 'granted')
  await mkdir(granted)
  const granting = withFileAccess(chat, 'grant', () => authorizeFile('write_file', join(granted, 'marker.txt')))
  decideFileAccess(chat, { ...fileQuestions(chat)[0], choice: 'always' })
  await granting
  await run('printf granted > ' + JSON.stringify(join(granted, 'marker.txt')))
  assert.equal(await readFile(join(granted, 'marker.txt'), 'utf8'), 'granted')
  await assert.rejects(run('printf outside > ' + JSON.stringify(join(base, 'still-outside.txt'))), /退出码/)
  assert.ok(!existsSync(join(base, 'still-outside.txt')))
  const result = await run('if printf changed > ../outside.txt; then exit 2; fi; echo running; exec sleep 60', true)
  assert.equal(result.content[0].type, 'text')
  const { id } = JSON.parse((result.content[0] as { text: string }).text) as TerminalJob
  t.after(() => stopTerminalJob(chat, id).catch(() => {}))
  for (let i = 0; i < 100 && !terminalLog(chat, id).output.includes('running'); i++) await delay(20)
  const log = terminalLog(chat, id)
  assert.equal(log.state, 'running')
  assert.match(log.output, /running/)
  assert.equal(terminalLog(chat, id, log.nextOffset).output, '')
  assert.equal(await readFile(join(base, 'outside.txt'), 'utf8'), 'original')
  assert.throws(() => terminalLog('other-chat', id), /当前对话/)
  assert.deepEqual(terminalJobs('other-chat'), [])
  await stopTerminalJob(chat, id)
  assert.equal(terminalLog(chat, id).state, 'stopped')
  await writeFile(join(cwd, 'server.cjs'), [
    "const http = require('node:http')",
    "const listener = http.createServer((req, res) => res.end('sandbox service'))",
    "listener.listen(0, '127.0.0.1', () => console.log('port=' + listener.address().port))",
  ].join('\n'))
  const service = await run('npm --version && exec node server.cjs', true)
  const serviceId = JSON.parse((service.content[0] as { text: string }).text).id as string
  t.after(() => stopTerminalJob(chat, serviceId).catch(() => {}))
  for (let i = 0; i < 250 && terminalLog(chat, serviceId).state === 'running' && !terminalLog(chat, serviceId).output.includes('port='); i++) await delay(20)
  const serverLog = terminalLog(chat, serviceId)
  assert.match(serverLog.output, /[0-9]+\.[0-9]+\.[0-9]+/)
  const port = /port=(\d+)/.exec(serverLog.output)?.[1]
  assert.ok(port, serverLog.output)
  const url = 'http://127.0.0.1:' + port
  if (process.platform === 'linux') {
    await assert.rejects(fetch(url, { signal: AbortSignal.timeout(5000) }))
  } else {
    assert.equal(await (await fetch(url, { signal: AbortSignal.timeout(5000) })).text(), 'sandbox service')
  }
  const slots = await Promise.all(Array.from({ length: 7 }, () => run('exec sleep 60', true)))
  assert.equal(slots.length, 7)
  await assert.rejects(run('touch rejected-job', true), /后台终端已满/)
  assert.ok(!existsSync(join(cwd, 'rejected-job')))
  await shutdownTerminals()
  await assert.rejects(run('touch after-shutdown'))
  assert.ok(!existsSync(join(cwd, 'after-shutdown')))
  assert.deepEqual(terminalJobs(chat), [])
  await assert.rejects(fetch(url, { signal: AbortSignal.timeout(5000) }))
})
