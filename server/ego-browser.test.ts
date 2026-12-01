import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { activeEgoBrowserRun, EgoBrowserRun, savedBrowserPreview } from './ego-browser'
import { Manager } from './manager'
import { managerPreview } from './manager-preview'
import type { ManagerChat } from '../shared/manager'
import { readImageSupport } from './read-file'
import { TestRunner as Runner } from './runner-fixture'
import { Store } from './store'

async function fakeEgo(t: import('node:test').TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'alpha ego test-'))
  const fixture = join(dir, 'cli.mjs')
  const log = join(dir, 'actions.jsonl')
  const cli = join(dir, process.platform === 'win32' ? 'ego-browser.cmd' : 'ego-browser')
  const original = process.env.ALPHA_EGO_BROWSER
  t.after(async () => {
    if (original === undefined) delete process.env.ALPHA_EGO_BROWSER
    else process.env.ALPHA_EGO_BROWSER = original
    await rm(dir, { recursive: true, force: true })
  })
  const image = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j4S8AAAAASUVORK5CYII='
  await writeFile(fixture, [
    "import { appendFile, readFile } from 'node:fs/promises'",
    "import { createHash } from 'node:crypto'",
    "import { text } from 'node:stream/consumers'",
    "if (process.argv[2] !== 'nodejs') throw new Error('invalid invocation')",
    'const script = await text(process.stdin)',
    'let resized = false',
    'const capture = values => appendFile(' + JSON.stringify(log) + ', JSON.stringify(values) + "\\n")',
    'const entries = new Map();',
    'for (const [id, event, state] of (await readFile(' + JSON.stringify(log) + ', "utf8").catch(() => "")).trim().split("\\n").filter(Boolean).map(JSON.parse)) {',
    '  if (event === "state") entries.set(id, state);',
    '}',
    'const listTaskSpaces = async () => [...entries.values()];',
    'const claimTaskSpace = async id => {',
    '  const entry = entries.get(id); if (entry.ownership !== "user") throw Error("not released");',
    '  entry.ownership = "agent"; await capture([id, "state", entry]); await capture([id, "claim"]); return taskSpace(id);',
    '};',
    'const taskSpace = async key => {',
    '  const id = typeof key === "number" ? key : parseInt(createHash("sha256").update(key).digest("hex").slice(0, 8), 16);',
    '  if (!entries.has(id)) {',
    '    const entry = {id, name:key, taskId:key, createdBy:"agent", ownership:"agent", targets:["t2","t1","manual"], labels:{t1:"p1",t2:"p2"}};',
    '    entries.set(id, entry); await capture([id, "state", entry]); await capture([id, "acquire"]);',
    '  }',
    '  const entry = entries.get(id); if (entry.ownership !== "agent") throw Error("control unavailable");',
    '  const space = entry.name;',
    '  return {spaceId: id, tabs: async () => entry.targets.map(targetId => ({label:entry.labels[targetId], openedBy: targetId === "t1" || targetId === "popup" ? "agent" : "unknown", targetId, page:targetId})),',
    '  adopt: async (tab, {as}) => { entry.labels[tab] = as; await capture([id, "state", entry]); },',
    '  finish: async ({keep}) => {',
    '    const removed = entry.targets.filter(key => entry.labels[key] && keep !== "all" && !keep.includes(entry.labels[key]));',
    '    entry.targets = entry.targets.filter(key => !removed.includes(key));',
    '    entry.ownership = "user"; entry.labels = {}; await capture([id, "state", entry]); await capture([id, "finish", removed, entry.targets]);',
    '  },',
    '  page: label => { if (!Object.values(entry.labels).includes(label)) throw Error("label lost"); return {',
    'goto: async url => capture([space, label, "open", url]),',
    'fill: async (target, value) => { await capture([space, label, "fill", target, value]); if (target === "#slow") await new Promise(resolve => setTimeout(resolve, 15000)) },',
    'snapshot: async () => script.includes("resolvedTarget") ? "textbox 搜索 [ref=35]" : "textbox 搜索 [ref=21]",',
    'click: async target => {',
    '  if (target !== "#popup") { if (target !== "@35" || !resized) throw Error("stale viewport or reference"); return; }',
    '  entry.targets.push("popup"); entry.labels.popup = "p9";',
    '  if (!entry.targets.includes("user-new")) entry.targets.unshift("user-new");',
    '  await capture([id, "state", entry]); return {popups:[{label:"p9", targetId:"popup"}]};',
    '},',
    'waitForFunction: async () => {},',
    'cdp: async method => { if (label === "p2") throw Error("capture failed"); if (method === "Emulation.setDeviceMetricsOverride") resized = true; return {data:' + JSON.stringify(image) + '} },',
    'evaluate: async () => { if (label === "p2") throw Error("capture failed"); return {width:800,height:600} },',
    '}; } }; };',
    'const AsyncFunction = (async () => {}).constructor',
    'await new AsyncFunction("taskSpace", "listTaskSpaces", "claimTaskSpace", script)(taskSpace, listTaskSpaces, claimTaskSpace)',
  ].join('\n'))
  await writeFile(cli, process.platform === 'win32'
    ? '@echo off\r\n"' + process.execPath + '" "%~dp0cli.mjs" %*\r\n'
    : '#!/bin/sh\nexec "' + process.execPath + '" "$(dirname "$0")/cli.mjs" "$@"\n')
  await chmod(cli, 0o755)
  process.env.ALPHA_EGO_BROWSER = cli

  return { dir, log, image, records: async () => (await readFile(log, 'utf8').catch(() => '')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) }
}

test('Pi screenshots require confirmed image input; text snapshots remain available', async t => {
  const { records, image } = await fakeEgo(t)
  const run = new EgoBrowserRun('vision-policy', new AbortController().signal)
  const [tool] = run.tools
  for (const support of [false, undefined]) {
    const result = await readImageSupport.run(() => support, () => tool.execute('shot', { action: 'screenshot' }))
    assert.equal(result.content.length, 1)
    assert.match(result.content[0].type === 'text' ? result.content[0].text : '', /snapshot/)
  }
  assert.deepEqual(await records(), [], 'blocked screenshot must not acquire a browser space')
  const snapshot = await readImageSupport.run(() => false, () => tool.execute('snapshot', { action: 'snapshot' }))
  assert.deepEqual(snapshot.content, [{ type: 'text', text: 'textbox 搜索 [ref=21]' }])
  const shot = await readImageSupport.run(() => true, () => tool.execute('shot', { action: 'screenshot' }))
  assert.deepEqual(shot.content[1], { type: 'image', mimeType: 'image/png', data: image })
  await run.close()
})

test('Ego Lite preserves actions, refs, viewports, screenshots and kept tabs', async t => {
  const { dir, log, image, records } = await fakeEgo(t)
  const oneRun = new EgoBrowserRun('one', new AbortController().signal)
  const twoRun = new EgoBrowserRun('two', new AbortController().signal)
  const [one] = oneRun.tools
  const [two] = twoRun.tools
  const value = '中文 "\n$(echo unsafe) & !%X%'
  await one.execute('1', { action: 'open', url: 'http://127.0.0.1:5566/' })
  await oneRun.close()
  const continued = new EgoBrowserRun('one', new AbortController().signal)
  const [again] = continued.tools
  const filled = await again.execute('2', { action: 'fill', target: '@21', value })
  assert.equal(filled.content.length, 1)
  await two.execute('3', { action: 'open', url: 'https://example.com/' })
  const actions = (await records()).filter(row => typeof row[0] === 'string')
  assert.equal(actions[0][0], actions[1][0])
  assert.notEqual(actions[0][0], actions[2][0])
  assert.deepEqual(actions[1].slice(1), ['p1', 'fill', '@21', value])
  const lifecycle = (await records()).filter(row => ['acquire', 'claim', 'finish'].includes(row[1])).map(row => row[1])
  assert.deepEqual(lifecycle, ['acquire', 'finish', 'claim', 'acquire'])
  const snapshot = await again.execute('4', { action: 'snapshot' })
  assert.deepEqual(snapshot.content, [{ type: 'text', text: 'textbox 搜索 [ref=21]' }])
  const shot = await again.execute('5', { action: 'screenshot' })
  assert.deepEqual(shot.content[1], { type: 'image', mimeType: 'image/png', data: image })
  await again.execute('6', { action: 'fill', page: 'p2', target: '@21', value: '' })
  await assert.rejects(again.execute('7', { action: 'screenshot', page: 'p2' }), /capture failed/)
  await again.execute('size', { action: 'resize', width: 390, height: 844 })
  await again.execute('fresh', { action: 'snapshot' })
  await again.execute('click', { action: 'click', target: '@21' })
  await assert.rejects(again.execute('8', { action: 'open', url: 'file:///etc/passwd' }), /HTTP/)
  await assert.rejects(again.execute('9', { action: 'snapshot' }, AbortSignal.abort()), /aborted/i)
  const controller = new AbortController()
  const slowCall = again.execute('slow', { action: 'fill', target: '#slow', value: '' }, controller.signal)
  for (let poll = 0; poll < 120; poll++) {
    if ((await readFile(log, 'utf8')).includes('#slow')) break
    await delay(25)
  }
  assert.match(await readFile(log, 'utf8'), /#slow/)
  const cancelledAt = Date.now()
  controller.abort()
  await assert.rejects(slowCall, /aborted/i)
  assert.ok(Date.now() - cancelledAt < 5000, 'cancel the active CLI process')
  await twoRun.close()
  assert.equal(activeEgoBrowserRun('one'), continued)
  await again.execute('still-active', { action: 'snapshot' })
  await continued.close()
  process.env.ALPHA_EGO_BROWSER = join(dir, 'missing')
  const unavailable = new EgoBrowserRun('one', new AbortController().signal)
  await assert.rejects(unavailable.tools[0].execute('10', { action: 'snapshot' }), /安装 Ego Lite/)
  await unavailable.close()
})


async function until(check: () => boolean | Promise<boolean>) {
  for (let poll = 0; poll < 250; poll++) {
    if (await check()) return
    await delay(20)
  }
  assert.fail('timed out waiting for manager lifecycle')
}

test('manager keeps control during a direct task and releases on success, error, pause and shutdown', async t => {
  const { records } = await fakeEgo(t)
  const storeDir = await mkdtemp(join(tmpdir(), 'alpha ego manager-'))
  const store = new Store(storeDir, [])
  const runner = new Runner(store, async () => '')
  const manager = new Manager(store, runner,
    async ({ messages }) => ({ kind: 'direct', agent: 'pi', text: '', input: messages.at(-1)!.text }),
    async () => ({ agents: [], sources: [], selectedSource: null }),
    async (_agent, input, _cwd, signal, { browserTools: [browser] }) => {
      await browser.execute('open', { action: 'open', url: 'https://example.com/' }, signal)
      await browser.execute('popup', { action: 'click', target: '#popup' }, signal)
      await browser.execute('read-popup', { action: 'snapshot', page: 'p9' }, signal)
      if (input === 'error') throw Error('model failure')
      if (input === 'pause' || input === 'shutdown') {
        await browser.execute('slow', { action: 'fill', target: '#slow', value: input }, signal)
      } else {
        assert.ok(activeEgoBrowserRun('manager'))
        await browser.execute('continue', { action: 'snapshot' }, signal)
      }
      return 'done'
    })
  t.after(async () => {
    await manager.shutdown()
    store.close()
    await rm(storeDir, { recursive: true, force: true })
  })

  manager.send('manager', 'success', 'success')
  await until(() => manager.get('manager').status === 'ready')
  assert.equal(activeEgoBrowserRun('manager'), undefined)
  const finishes = async () => (await records()).filter(row => row[1] === 'finish')
  assert.equal((await finishes()).length, 1)

  manager.send('manager', 'failure', 'error')
  await until(() => manager.get('manager').status === 'error')
  assert.equal((await finishes()).length, 2)

  manager.send('manager', 'cancel', 'pause')
  await until(async () => (await records()).some(row => row[3] === '#slow' && row[4] === 'pause'))
  const stale = activeEgoBrowserRun('manager')!
  manager.pause('manager')
  manager.resume('manager')
  await until(() => manager.get('manager').status === 'ready')
  await stale.close()
  await assert.rejects(stale.tools[0].execute('stale-preview', { action: 'screenshot' }), /aborted/i)
  assert.equal((await finishes()).length, 4)
  const phases = (await records()).filter(row => ['acquire', 'claim', 'finish'].includes(row[1])).map(row => row[1])
  assert.deepEqual(phases, ['acquire', 'finish', 'claim', 'finish', 'claim', 'finish', 'claim', 'finish'])

  manager.send('other', 'shutdown', 'shutdown')
  await until(async () => (await records()).some(row => row[3] === '#slow' && row[4] === 'shutdown'))
  await manager.shutdown()
  const completed = await finishes()
  assert.equal(completed.length, 5)
  for (const [index, [, , removed, retained]] of completed.entries()) {
    // Fresh spaces own their seed page. Runs that reclaim a space only
    // own the popup. All three user targets must survive every exit path.
    assert.deepEqual(removed.sort(), index === 0 || index === 4 ? ['popup', 't1'] : ['popup'])
    assert.deepEqual(retained.sort(), ['manual', 't2', 'user-new'])
  }
  assert.equal(activeEgoBrowserRun('other'), undefined)
})


test('a short text-only browser task leaves a frame for a viewer who opens the panel later', async t => {
  const { image } = await fakeEgo(t)
  const browser = new EgoBrowserRun('late-viewer', new AbortController().signal, true)
  await readImageSupport.run(() => false, async () => {
    try {
      const result = await browser.tools[0].execute('open', { action: 'open', url: 'https://example.com/' })
      assert.deepEqual(result.content, [{ type: 'text', text: '已打开网页' }])
      const denied = await browser.tools[0].execute('shot', { action: 'screenshot' })
      assert.deepEqual(denied.content.map(part => part.type), ['text'])
    } finally { await browser.close() }
  })
  assert.equal(savedBrowserPreview('late-viewer', 'scope:shot', 'p1'), image)
  assert.equal(savedBrowserPreview('late-viewer', 'scope:other', 'p1'), undefined)
  assert.equal(savedBrowserPreview('late-viewer', 'scope:shot', 'p2'), undefined)
  assert.equal(savedBrowserPreview('other-viewer', 'scope:shot', 'p1'), undefined)
})

test('a preview borrows the live run and ends without acquiring or retaining control', async t => {
  const { image, records } = await fakeEgo(t)
  const browser = new EgoBrowserRun('preview', new AbortController().signal, true)
  const call = { id: 'scope:open', name: 'browser_use', state: 'running', target: 'p1' }
  const server = createServer((req, res) => {
    const chat = { status: 'pending', messages: [{ subagents: [{ activities: [{ at: new Date().toISOString(), tool: call }] }] }] } as ManagerChat
    void managerPreview(req, res, () => chat).catch(() => { res.writeHead(409).end() })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => { await browser.close(); server.closeAllConnections(); server.close() })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const url = `http://127.0.0.1:${address.port}/manager-preview.png?chat=preview&page=p1&call=scope:open`
  const fetchPreview = () => fetch(url, { signal: AbortSignal.timeout(5000) })
  assert.match(await (await fetchPreview()).text(), /retry: 350/)
  assert.deepEqual(await records(), [])

  await browser.tools[0].execute('open', { action: 'open', url: 'https://example.com/' })
  const reader = (await fetchPreview()).body!.pipeThrough(new TextDecoderStream()).getReader()
  let output = ''
  while (!output.includes(image)) {
    const { value, done } = await reader.read()
    assert.ok(!done, 'preview ended before sending a frame')
    output += value
  }
  await browser.close()
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    output += value
  }
  assert.match(output, /event: ended/)
  call.state = 'succeeded'
  const reopened = await (await fetchPreview()).text()
  assert.ok(reopened.includes(image), 'a collapsed panel opened after the call must receive its final frame')
  assert.match(reopened, /event: ended/)
  assert.equal((await fetch(url.replace('scope:open', 'other'))).status, 409)
  assert.equal((await fetch(url.replace('page=p1', 'page=p2'))).status, 409)
  assert.deepEqual((await records()).filter(row => ['acquire', 'claim', 'finish'].includes(row[1])).map(row => row[1]), ['acquire', 'finish'])
})
