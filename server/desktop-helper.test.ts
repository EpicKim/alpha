import assert from 'node:assert/strict'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { once } from 'node:events'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { desktopHelper } from './desktop-helper'

type Request = { action: string; holdMs?: number; text?: string }

function session(t: TestContext, source: string, maxReplyBytes = 1024) {
  const turn = new AbortController()
  t.after(() => turn.abort())
  const children: ChildProcessWithoutNullStreams[] = []
  const run = desktopHelper<Request, { text: string }>(turn.signal, {
    start() {
      const child = spawn(process.execPath, ['-e', source], { stdio: 'pipe' })
      children.push(child)
      return child
    },
    startupError: 'failed to start', maxReplyBytes,
  })
  return { children, run, turn }
}

test('helper is lazy and serial, handles split UTF-8 and errors, and exits with its turn', async t => {
  const { children, run, turn } = session(t, `
    require('node:readline').createInterface({input: process.stdin}).on('line', line => {
      const req = JSON.parse(line)
      if (req.action === 'fail') return console.log(JSON.stringify({error:{message:'操作失败',code:'invalid_request'}}))
      const data = Buffer.from(JSON.stringify({text:req.text}) + '\\n')
      process.stdout.write(data.subarray(0, 10))
      setImmediate(() => process.stdout.write(data.subarray(10)))
    })
  `, 256_000)
  const { signal } = turn
  assert.equal(children.length, 0)
  const text = '中😀\n'.repeat(20000)
  const first = run({ action: 'type', text }, signal)
  await assert.rejects(run({ action: 'inspect' }, signal), /正在进行/)
  assert.deepEqual(await first, { text })
  await assert.rejects(run({ action: 'fail' }, signal), { message: '操作失败', code: 'invalid_request' })
  assert.deepEqual(await run({ action: 'type', text }, signal), { text })
  assert.equal(children.length, 1)
  const closed = once(children[0], 'close')
  turn.abort()
  await closed
  await assert.rejects(run({ action: 'inspect' }, signal), { name: 'AbortError' })
})

test('a permission error retires the helper before the next explicit request', async t => {
  const { children, run, turn } = session(t, `
    require('node:readline').createInterface({input: process.stdin}).on('line', line => {
      if (JSON.parse(line).action === 'open') console.log(JSON.stringify({error:{code:'permissions_pending',message:'请授权'}}))
      else console.log(JSON.stringify({text:'ok'}))
    })
  `)
  await assert.rejects(run({ action: 'open' }, turn.signal), { code: 'permissions_pending', message: '请授权' })
  assert.equal(children.length, 1)
  assert.deepEqual(await run({ action: 'inspect' }, turn.signal), { text: 'ok' })
  assert.equal(children.length, 2)
})

test('a crash or oversized response cannot replay the request', async t => {
  const { children, run, turn } = session(t, `
    process.stdin.once('data', data => {
      if (JSON.parse(data).action === 'click') process.exit(1)
      console.log('x'.repeat(2048))
    })
  `)
  await assert.rejects(run({ action: 'click' }, turn.signal), /勿重复输入/)
  assert.equal(children.length, 1)
  await assert.rejects(run({ action: 'inspect' }, turn.signal), /过大/)
  assert.equal(children.length, 2)
})

for (const request of [
  { action: 'click' }, { action: 'key' }, { action: 'type' }, { action: 'scroll' },
  { action: 'drag' }, { action: 'paste' }, { action: 'key', holdMs: 50 }, { action: 'click', holdMs: 50 },
]) {
  test(`cancel ${request.action}${request.holdMs ? ' hold' : ''} signals EOF and waits for release and exit`, { timeout: 10000 }, async t => {
    const { children, run, turn } = session(t, `
      process.stdin.once('data', () => process.stderr.write('down'))
      process.stdin.once('end', () => {
        console.log(JSON.stringify({text:'late reply'}))
        process.stderr.write('up')
      })
    `)
    const tool = new AbortController()
    const pending = run(request, AbortSignal.any([tool.signal, turn.signal]))
    const child = children[0]
    let events = ''
    child.stderr.on('data', chunk => { events += chunk })
    await once(child.stderr, 'data')
    if (request.action === 'drag') turn.abort()
    else tool.abort()
    await assert.rejects(pending, /已取消/)
    assert.equal(events, 'downup')
    assert.equal(child.exitCode, 0)
  })
}

test('native helper returns consecutive validation errors without accessing a window', {
  skip: !['darwin', 'win32'].includes(process.platform), timeout: 120000,
}, async t => {
  const turn = new AbortController()
  t.after(() => turn.abort())
  const mac = process.platform === 'darwin'
  let starts = 0
  const run = desktopHelper<Request, unknown>(turn.signal, {
    start() {
      starts++
      const script = fileURLToPath(new URL(`../scripts/desktop-control.${mac ? 'swift' : 'ps1'}`, import.meta.url))
      return mac ? spawn('/usr/bin/swift', [script], { detached: true, cwd: '/', stdio: 'pipe' })
        : spawn(join(process.env.SystemRoot!, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
          ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script], { windowsHide: true, stdio: 'pipe' })
    },
    startupError: 'failed to start', processGroup: mac, maxReplyBytes: 4096,
  })
  await assert.rejects(run({ action: 'invalid' }, turn.signal), /受支持的 action|不支持的窗口操作/)
  await assert.rejects(run({ action: 'key', holdMs: 3001 }, turn.signal), /长按/)
  assert.equal(starts, 1)
})
