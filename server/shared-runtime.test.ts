import assert from 'node:assert/strict'
import { fork, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer, request } from 'node:http'
import { DatabaseSync } from 'node:sqlite'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { SharedRuntime } from './shared-runtime'

if (process.argv[2] !== '--runtime-worker') test('upgrade waits for the old owner before retiring empty SQLite lock files', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'alpha-old-owner-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const path = join(directory, 'runtime-lock.sqlite')
  const legacy = new DatabaseSync(path)
  new DatabaseSync(join(directory, 'memory-state.sqlite')).close()
  const runtime = new SharedRuntime(directory, async () => {}, async () => {})
  try {
    legacy.exec('BEGIN IMMEDIATE')
    await assert.rejects(runtime.prepare(), /请先退出/)
    assert.ok(existsSync(path))
    legacy.close()
    assert.ok(await runtime.prepare())
    assert.equal(existsSync(path), false)
    assert.equal(existsSync(join(directory, 'memory-state.sqlite')), false)
  } finally {
    if (legacy.isOpen) legacy.close()
    await runtime.close(async () => {})
  }
})

if (process.argv[2] === '--runtime-worker') {
  const runtime = new SharedRuntime(process.argv[3], async () => {}, async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.write('data: ' + process.pid + '\n\n')
    res.end('data: ' + body + '\n\n')
  })
  const server = createServer((req, res) => {
    void runtime.dispatch(req, res).catch(() => { res.writeHead(500); res.end() })
  })
  server.listen(0, '127.0.0.1', async () => {
    await runtime.prepare()
    const address = server.address()
    if (address && typeof address !== 'string') process.send?.(address.port)
  })
  process.once('disconnect', async () => { await runtime.close(async () => {}); process.exit(0) })
} else test('both servers use the same execution process and a surviving peer takes over after a crash', { timeout: 15000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'alpha-runtime-test-'))
  const children: ChildProcess[] = []
  async function launch() {
    const child = fork(fileURLToPath(import.meta.url), ['--runtime-worker', directory], { execArgv: ['--import', 'tsx'], silent: true })
    children.push(child)
    const [port] = await once(child, 'message')
    return { child, url: 'http://127.0.0.1:' + port }
  }
  try {
    const first = await launch()
    const second = await launch()
    const secretFile = JSON.parse(await readFile(join(directory, 'runtime-endpoint.json'), 'utf8'))
    const refused = await new Promise<number | undefined>((resolve, reject) => {
      request({ socketPath: secretFile.path }, res => { res.resume(); resolve(res.statusCode) }).on('error', reject).end()
    })
    assert.equal(refused, 403)
    const run = (url: string) => fetch(url, { method: 'POST', body: 'payload' }).then(res => res.text())
    const expected = (pid?: number) => 'data: ' + pid + '\n\ndata: payload\n\n'
    assert.equal(await run(first.url), expected(first.child.pid))
    assert.equal(await run(second.url), expected(first.child.pid))
    const exited = once(first.child, 'exit')
    first.child.kill()
    await exited
    assert.equal(await run(second.url), expected(second.child.pid))
  } finally {
    await Promise.all(children.filter(child => child.exitCode === null && child.signalCode === null).map(async child => {
      const exited = once(child, 'exit')
      if (child.connected) child.disconnect()
      await exited
    }))
    await rm(directory, { recursive: true, force: true })
  }
})
