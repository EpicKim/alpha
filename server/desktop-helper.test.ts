import assert from 'node:assert/strict'
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { once } from 'node:events'
import { copyFile, mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import test, { type TestContext } from 'node:test'
import { buildDesktopBinary } from './desktop-build'
import { nativeDesktopHelper, nativeDesktopOverlay, prepareDesktopControl, prepareDesktopOverlay } from './desktop-native'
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

function delayedOverlay() {
  const events: string[] = []
  let resolve!: (path: string) => void
  const ready = new Promise<string>(done => { resolve = done })
  const overlay = nativeDesktopOverlay(path => {
    events.push(`start ${path}`)
    return {
      write(line) { events.push(line) },
      async prepareCapture() { events.push('capture') },
      async end() { events.push('end') },
    }
  }, ready)
  return { events, overlay, finishBuild() { resolve('overlay'); return ready } }
}

test('an indicator that finishes building late tracks only the latest window', async () => {
  const { events, overlay, finishBuild } = delayedOverlay()
  overlay.write('track 17 42')
  overlay.write('track 17 43')
  assert.deepEqual(events, [])
  await finishBuild()
  overlay.write('track 17 44')
  await overlay.end()
  assert.deepEqual(events, ['start overlay', 'track 17 43', 'track 17 44', 'end'])
})

test('an indicator cannot start after its turn ends', async () => {
  const { events, overlay, finishBuild } = delayedOverlay()
  overlay.write('track 17 42')
  await overlay.end()
  await finishBuild()
  assert.deepEqual(events, [])
})

test('Windows waits for capture to finish and restores the last target on failure', async () => {
  for (const outcome of ['click 12 13', 'resume']) {
    const { events, overlay, finishBuild } = delayedOverlay()
    overlay.write('display 50 60')
    await overlay.prepareCapture()
    await finishBuild()
    assert.deepEqual(events, [])
    overlay.write(outcome)
    await overlay.prepareCapture()
    overlay.write('resume')
    await overlay.end()
    assert.deepEqual(events, ['start overlay', outcome === 'resume' ? 'display 50 60' : outcome, 'capture', 'resume', 'end'])
  }
})

test('a broken capture pipe retires the indicator once without rejecting turn cleanup', async () => {
  const events: string[] = []
  const ready = Promise.resolve('overlay')
  const overlay = nativeDesktopOverlay(() => ({
    write(line) { events.push(line) },
    async prepareCapture() { throw new Error('pipe closed') },
    async end() { events.push('end'); throw new Error('already closed') },
  }), ready)
  overlay.write('display 50 60')
  await ready
  await overlay.prepareCapture()
  overlay.write('resume')
  await overlay.end()
  assert.deepEqual(events, ['display 50 60', 'end'])
})

const native = { skip: !['darwin', 'win32'].includes(process.platform), timeout: 130_000 }

// Keep the test builds isolated from the dev server and any previous release artifacts.
async function fixture(t: TestContext) {
  const output = join(import.meta.dirname, '../output')
  await mkdir(output, { recursive: true })
  const root = await mkdtemp(join(output, 'desktop-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, 'server'))
  await mkdir(join(root, 'scripts'))
  return root
}

async function writeSources(root: string) {
  const scripts = join(root, 'scripts')
  if (process.platform === 'darwin') {
    for (const name of ['desktop-control', 'desktop-overlay']) await writeFile(join(scripts, `${name}.swift`), 'print("ready")')
  } else {
    for (const name of ['desktop-control-windows', 'desktop-overlay']) await writeFile(join(scripts, `${name}.cs`), 'class Test { static void Main() {} }')
    await writeFile(join(scripts, 'desktop-overlay.xaml'), '<Window/>')
  }
}

test('release files include both helpers for the target architecture on a clean build', native, async t => {
  const { Arch, MacPackager, Packager, WinPackager } = await import('electron-builder')
  const projectDir = await fixture(t)
  await writeSources(projectDir)
  for (const file of ['package.json', 'electron-builder.yml', 'scripts/build-desktop.ts', 'server/desktop-build.ts']) {
    await copyFile(join(import.meta.dirname, '..', file), join(projectDir, file))
  }
  const info = new Packager({ projectDir })
  await info.validateConfig()
  const { beforePack, files } = info.config
  assert.ok(typeof beforePack === 'function' && Array.isArray(files))
  const nativeFiles = files.find(item => typeof item === 'object' && item.to === 'native')
  assert.ok(typeof nativeFiles === 'object' && nativeFiles.from && nativeFiles.filter)
  const mac = process.platform === 'darwin'
  const packager = mac ? new MacPackager(info) : new WinPackager(info)
  const arch = process.arch === 'x64' ? Arch.arm64 : Arch.x64
  const outDir = join(projectDir, 'output/desktop')
  await beforePack({ packager, arch, electronPlatformName: process.platform, outDir, appOutDir: outDir, targets: [] })
  const from = packager.expandMacro(nativeFiles.from, Arch[arch])
  for (const name of ['desktop-control', 'desktop-overlay']) {
    const filename = mac ? name : `${name}.exe`
    assert.ok(nativeFiles.filter.includes(filename))
    const path = join(projectDir, from, filename)
    assert.ok((await stat(path)).isFile())
    if (mac) assert.equal(spawnSync('/usr/bin/lipo', ['-archs', path], { encoding: 'utf8' }).stdout.trim(), arch === Arch.arm64 ? 'arm64' : 'x86_64')
  }
})

test('later turns recover from a failed indicator build and a cleared development cache', native, async t => {
  const root = await fixture(t)
  const outfile = join(root, 'server', 'desktop-native.mjs')
  await build({ entryPoints: [join(import.meta.dirname, 'desktop-native.ts')], outfile, bundle: true, platform: 'node', format: 'esm' })
  const programs: typeof import('./desktop-native') = await import(pathToFileURL(outfile).href)
  const warning = t.mock.method(console, 'warn', () => {})
  assert.equal(await programs.prepareDesktopOverlay(), undefined)
  assert.equal(warning.mock.callCount(), 1)
  warning.mock.restore()
  await writeSources(root)
  const [control, overlay] = await Promise.all([programs.prepareDesktopControl(), programs.prepareDesktopOverlay()])
  assert.ok(overlay)
  await rm(control)
  assert.equal(await programs.prepareDesktopControl(), control)
  assert.ok((await stat(control)).isFile())
})

test('cancel while preparing a native helper does not cancel the shared build', native, async t => {
  const turn = new AbortController()
  t.after(() => turn.abort())
  const run = nativeDesktopHelper<Request, unknown>(turn.signal, 4096)
  const tool = new AbortController()
  const pending = run({ action: 'invalid' }, tool.signal)
  const ready = prepareDesktopControl()
  assert.equal(prepareDesktopControl(), ready)
  tool.abort()
  await assert.rejects(pending, { name: 'AbortError' })
  await ready
  await assert.rejects(run({ action: 'invalid' }, turn.signal), /受支持的 action|不支持的窗口操作/)
  await assert.rejects(run({ action: 'key', holdMs: 3001 }, turn.signal), /长按/)
})

test('compiled helper handles multiple UTF-8 lines per read without accessing a window', native, async () => {
  const path = await prepareDesktopControl()
  const input = '{"action":"中文😀"}\n{"action":"key","holdMs":3001}\n'
  const result = spawnSync(path, { input, encoding: 'utf8', windowsHide: true, timeout: 10_000 })
  assert.equal(result.status, 0, result.stderr)
  const messages = result.stdout.trim().split('\n').map(line => JSON.parse(line).error.message)
  assert.equal(messages.length, 2)
  assert.match(messages[0], /受支持的 action|不支持的窗口操作/)
  assert.match(messages[1], /长按/)
  const before = await stat(path)
  assert.equal(await buildDesktopBinary('desktop-control'), path)
  assert.equal((await stat(path)).mtimeMs, before.mtimeMs)
})

test('compiled overlay can load its resources and exit at EOF without drawing', native, async () => {
  const path = await prepareDesktopOverlay()
  assert.ok(path)
  const result = spawnSync(path, { input: '', encoding: 'utf8', windowsHide: true, timeout: 10_000 })
  assert.equal(result.status, 0, result.stderr)
})
