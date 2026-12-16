import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { createWindowsDesktopTools } from './desktop-control-windows'
import { createDesktopTools } from './desktop-control'

type Deps = NonNullable<Parameters<typeof createDesktopTools>[3]>
type MacInvoke = NonNullable<Deps['invoke']>
type Request = Parameters<MacInvoke>[0]
type Reply = Awaited<ReturnType<MacInvoke>>
type Element = NonNullable<Reply['elements']>[number]
const app = 'com.example.Editor', other = 'com.example.Other', provider = 'Test provider'
const open = { action: 'open', app } as const

function root(name = app): Element {
  return { id: 0, key: 'w|AXWindow|', depth: 0, text: `AXWindow "${name}" @(0,0 100x80)` }
}
function save(text = 'AXButton "Save" [AXPress] @(10,10 20x10)'): Element {
  return { id: 1, key: 'w.0|AXButton|save', depth: 1, text }
}
function field(text = 'AXTextField "Title" value="hi" @(10,40 60x20)'): Element {
  return { id: 2, key: 'w.1|AXTextField|title', depth: 1, text }
}

function reply(n: number, name = app, elements: Element[] = [root(name), save(), field()]): Reply {
  return {
    frame: { app: name, background: false, pid: 17, windowId: 42, x: 12, y: 20, width: 50, height: 40,
      pixelWidth: 100, pixelHeight: 80, capturedAt: n, sha256: String(n).padStart(64, '0') },
    image: `iVBORw0KGgo${n}`,
    elements,
    truncated: false,
  }
}

function session(t: TestContext, overrides: Partial<Deps> = {}, supportsImages = true, platform: NodeJS.Platform = 'darwin') {
  const turn = new AbortController()
  t.after(() => turn.abort()) // release the module-wide owner even on assertion failure
  const requests: Request[] = [], approvals: [string, string][] = []
  const [tool] = createDesktopTools(provider, supportsImages, turn.signal, {
    platform,
    overlay: overrides.overlay,
    authorize: async (target, recipient, signal) => {
      approvals.push([target, recipient])
      await overrides.authorize?.(target, recipient, signal)
    },
    invoke: async (request, signal) => {
      requests.push(request)
      return overrides.invoke ? overrides.invoke(request, signal) : reply(requests.length, request.app ?? app)
    },
  })
  const run = (input: Record<string, unknown>, signal?: AbortSignal) => tool.execute('test', input as never, signal)
  return { run, turn, requests, approvals }
}

type Result = Awaited<ReturnType<ReturnType<typeof session>['run']>>
function textOf(result: Result) {
  return result.content.filter(item => item.type === 'text').map(item => item.text).join('\n')
}
function viewOf(result: Result) {
  const token = textOf(result).match(/^view: (\S+)$/m)?.[1]
  assert.ok(token, 'expected a view token in the observation')
  return token
}
function imageOf(result: Result) {
  return result.content.find(item => item.type === 'image')
}

test('macOS distinguishes an observed activation from a continuously background result', async t => {
  const { run, requests } = session(t, { invoke: async request => {
    const result = reply(1)
    result.frame!.background = !request.foreground
    result.sawActivation = request.action === 'open' && !request.foreground
    return result
  } })
  assert.match(textOf(await run(open)), /当前后台，期间曾切到前台/)
  assert.equal(requests[0].foreground, undefined)
  assert.doesNotMatch(textOf(await run({ action: 'inspect' })), /曾切到前台/)
  assert.match(textOf(await run({ ...open, foreground: true })), / · 前台 · /)
  assert.equal(requests.at(-1)?.foreground, true)
})

test('macOS offers a windowless app’s menu without sending input and consumes it only once', async t => {
  let serial = 0
  const { run, requests } = session(t, { invoke: async request => {
    if (request.action === 'open' || request.action === 'inspect') {
      return { menu: { pid: 17, title: '新建', background: true, token: `menu-${++serial}` } }
    }
    const window = reply(1)
    window.frame!.background = true
    return window
  } })
  const opened = await run({ ...open, foreground: false })
  assert.match(textOf(opened), /后台 · 无窗口[\s\S]*0 AXMenuItem "新建"/)
  assert.equal(imageOf(opened), undefined)
  const click = { action: 'click', index: 0, view: viewOf(opened) }
  await assert.rejects(run({ ...click, count: 2 }), /菜单项/)
  await assert.rejects(run({ action: 'key', key: 'Return', view: click.view }), /菜单项/)
  const view = viewOf(await run({ action: 'inspect' }))
  await assert.rejects(run(click), /凭据/)
  const doc = await run({ ...click, view })
  assert.match(textOf(doc), /后台 · 窗口 42/)
  assert.ok(imageOf(doc))
  await assert.rejects(run({ ...click, view }), /凭据/)
  assert.deepEqual(requests, [open, { action: 'inspect', app }, { action: 'pressMenu', app, menuToken: view }])
})

test('macOS screenshot-only mode never grants a windowless menu action', async t => {
  const { run, requests } = session(t, { invoke: async () => ({
    menu: { pid: 17, title: '新建', background: true, token: `menu-${requests.length}` },
  }) })
  const view = viewOf(await run(open))
  await assert.rejects(run({ action: 'inspect', output: 'screenshot' }), /没有可截图的窗口/)
  await assert.rejects(run({ action: 'click', index: 0, view }), /凭据/)
  await assert.rejects(run({ action: 'key', key: 'cmd+n', view: 'menu-2' }), /凭据/)
  assert.equal(requests.length, 2)
})

test('macOS keeps the explicit input mode across inspect and resets it on each open', async t => {
  const { run, requests } = session(t)
  for (const input of [{ ...open, foreground: true }, open]) {
    await run(input)
    const view = viewOf(await run({ action: 'inspect' })) // target is already frontmost
    await run({ action: 'click', view, x: 5, y: 10 })
  }
  assert.deepEqual(requests.map(r => r.foreground), [true, true, true, undefined, undefined, undefined])
})

test('macOS a failed foreground open or a restarted app cannot grant global pointer input', async t => {
  let pid = 17
  const { run, requests } = session(t, { invoke: async request => {
    if (request.action === 'open' && pid === 17) throw new Error('activation failed')
    const result = reply(1)
    result.frame!.pid = pid
    return result
  } })
  const front = { ...open, foreground: true }
  await assert.rejects(run(front), /activation failed/)
  for (const next of [18, 19]) {
    pid = next
    const view = viewOf(await run({ action: 'inspect' }))
    await run({ action: 'click', x: 5, y: 10, view })
    assert.equal(requests.at(-1)?.foreground, undefined)
    if (pid === 18) await run(front)
  }
})

test('open authorizes once and returns the window image with a full accessibility tree', async t => {
  const s = session(t)
  const first = await s.run(open)
  assert.deepEqual(s.requests, [open])
  assert.deepEqual(s.approvals, [[app, provider]])
  assert.deepEqual(imageOf(first), { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo1' })
  const text = textOf(first)
  assert.match(text, /view: \S+/)
  assert.match(text, /AX（3 个元素；索引来自本次观察）/)
  assert.match(text, /^0 AXWindow/m)
  assert.match(text, /^ {2}1 AXButton "Save"/m)
  assert.match(text, /^ {2}2 AXTextField "Title"/m)
})

test('element indices work only for the observation that returned them', async t => {
  const s = session(t)
  const view = viewOf(await s.run(open))
  const click = { action: 'click', app, view, index: 1 }
  const clicked = await s.run(click)
  assert.deepEqual(s.requests[1].frame, reply(1).frame)
  assert.deepEqual(s.requests[1].target, { key: 'w.0|AXButton|save' })
  assert.deepEqual(imageOf(clicked), { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo2' })
  assert.notEqual(viewOf(clicked), view)
  await assert.rejects(s.run(click), /截图凭据/)
  const next = viewOf(clicked)
  await assert.rejects(s.run({ action: 'click', app, view: next, index: 99 }), /索引已失效/)
  await assert.rejects(s.run({ action: 'click', app, view: next, index: 1, x: 1, y: 1 }), /二选一/)
  await assert.rejects(s.run({ action: 'click', app, view: next, x: 100, y: 0 }), /坐标/)
  await assert.rejects(s.run({ action: 'click', app, view: next, x: 1.5, y: 0 }), /坐标/)
  const byPoint = await s.run({ action: 'click', app, view: next, x: 99, y: 79 })
  assert.equal(s.requests.at(-1)?.x, 99)
  assert.equal(s.requests.at(-1)?.target, undefined)
  assert.notEqual(viewOf(byPoint), next)
})

test('inspect returns a stable-id diff and full restores the complete tree', async t => {
  const changed = save('AXButton "Save as" [AXPress] @(10,10 20x10)')
  const added: Element = { id: 3, key: 'w.2|AXButton|close', depth: 1, text: 'AXButton "Close" [AXPress] @(70,10 20x10)' }
  let step = 0
  const s = session(t, { invoke: async () => {
    step++
    return step === 1 ? reply(1) : reply(step, app, [root(), changed, added])
  } })
  const view = viewOf(await s.run(open))
  const inspected = await s.run({ action: 'inspect', app, view })
  assert.deepEqual(s.requests[1].previous, [
    { key: 'w|AXWindow|', id: 0 },
    { key: 'w.0|AXButton|save', id: 1 },
    { key: 'w.1|AXTextField|title', id: 2 },
  ])
  const text = textOf(inspected)
  assert.match(text, /AX 变化：1 新增，1 变更，1 移除/)
  assert.match(text, /~ 1 AXButton "Save as"/)
  assert.match(text, /\+ 3 AXButton "Close"/)
  assert.match(text, /- 2 AXTextField "Title"/)
  assert.doesNotMatch(text, /^ {2}0 AXWindow/m)
  assert.doesNotMatch(text, /无变化/)
  const full = await s.run({ action: 'inspect', app, full: true })
  assert.match(textOf(full), /AX（3 个元素；索引来自本次观察）/)
  assert.match(textOf(full), /^0 AXWindow/m)
  assert.match(textOf(full), /^ {2}3 AXButton "Close"/m)
  assert.doesNotMatch(textOf(full), /^ {2}2 AXTextField/m)
})

test('macOS starts a full tree when a panel opens a document or its app restarts', async t => {
  const s = session(t, { invoke: async request => {
    const result = reply(1)
    if (request.action !== 'open') result.frame!.windowId = 43
    if (request.action === 'inspect') result.frame!.pid = 18
    return result
  } })
  const view = viewOf(await s.run(open))
  const clicked = await s.run({ action: 'click', index: 1, view })
  assert.match(textOf(clicked), /AX（3 个元素/)
  assert.match(textOf(await s.run({ action: 'inspect' })), /AX（3 个元素/)
  assert.equal(s.requests[2].frame?.windowId, 43)
  assert.match(textOf(await s.run({ action: 'inspect' })), /AX 无变化/)
  await s.run(open)
  assert.deepEqual(s.requests.at(-1), open)
})

test('actions map element or pixel targets onto the native protocol', async t => {
  const s = session(t)
  let view = viewOf(await s.run(open))
  const next = async (input: Record<string, unknown>) => {
    const result = await s.run({ ...input, app, view })
    view = viewOf(result)
    return s.requests.at(-1)!
  }
  const scroll = await next({ action: 'scroll', index: 2, direction: 'down', pages: 0.5 })
  assert.deepEqual(scroll.target, { key: 'w.1|AXTextField|title' })
  assert.equal(scroll.direction, 'down')
  assert.equal(scroll.pages, 0.5)
  const key = await next({ action: 'key', key: 'super+c' })
  assert.equal(key.key, 'super+c')
  const typed = await next({ action: 'type', index: 2, text: 'hello' })
  assert.deepEqual(typed.target, { key: 'w.1|AXTextField|title' })
  assert.equal(typed.text, 'hello')
  const pasted = await next({ action: 'paste', text: 'long text' })
  assert.equal(pasted.text, 'long text')
  const set = await next({ action: 'set', index: 2, text: '' })
  assert.equal(set.text, '')
  const drag = await next({ action: 'drag', x: 10, y: 10, toX: 60, toY: 60 })
  assert.deepEqual([drag.x, drag.y, drag.toX, drag.toY], [10, 10, 60, 60])
  const clicked = await next({ action: 'click', index: 1, count: 2 })
  assert.equal(clicked.count, 2)
  assert.deepEqual(s.requests.map(request => request.action), ['open', 'scroll', 'key', 'type', 'paste', 'set', 'drag', 'click'])
})

test('macOS forwards button, count, modifier and hold without losing the indexed or pixel target', async t => {
  const { run, requests } = session(t)
  let view = viewOf(await run(open))
  for (const action of [
    { action: 'click', index: 1, button: 'right' }, { action: 'move', index: 1 },
    { action: 'click', x: 1, y: 2, button: 'middle', holdMs: 3000 },
    { action: 'click', index: 1, button: 'left', modifier: 'cmd', count: 3 },
    { action: 'drag', button: 'right', x: 1, y: 2, toX: 98, toY: 79, modifier: 'alt' },
    { action: 'click', x: 0, y: 0, button: 'x1' }, { action: 'click', x: 1, y: 1, button: 'x2' },
    { action: 'scroll', index: 1, direction: 'down', modifier: 'ctrl' },
    { action: 'key', key: 'shift+Left', holdMs: 250 },
  ]) {
    const used = view
    view = viewOf(await run({ ...action, view, app }))
    const { previous, frame, ...sent } = requests.at(-1)!
    const { index, ...fields } = action
    assert.equal(frame?.windowId, 42)
    assert.equal(previous?.length, 3)
    assert.deepEqual(sent, index === undefined ? { ...fields, app } : { ...fields, app, target: { key: save().key } })
    await assert.rejects(run({ ...action, view: used, app }), /截图凭据/)
  }
})

test('macOS expands shifted punctuation once and preserves the shortcut modifiers', async t => {
  const { run, requests } = session(t)
  let view = viewOf(await run(open))
  for (const [key, expected] of [['cmd++', 'cmd+shift+='], ['ctrl+?', 'ctrl+shift+/'], ['cmd+shift+{', 'cmd+shift+['], ['!', 'shift+1']]) {
    view = viewOf(await run({ action: 'key', key, app, view }))
    assert.equal(requests.at(-1)?.key, expected)
  }
})

test('both platforms reject invalid gestures before dispatch and preserve Unicode text', async t => {
  const mac = session(t), win = windowsSession(t)
  const macView = viewOf(await mac.run(open)), winView = await win.run({ action: 'open' })
  for (const input of [
    { action: 'click', button: 'other' }, { action: 'click', modifier: 'other' }, { action: 'click', count: 2, holdMs: 5 },
    { action: 'click', count: 0 }, { action: 'click', count: 4 }, { action: 'move', button: 'right' },
    { action: 'key', key: 'a', holdMs: 3001 }, { action: 'drag', toX: 2, toY: 3, holdMs: 5 },
    { action: 'scroll', direction: 'left', count: 1 }, { action: 'type', text: 'bad\0' },
  ]) {
    await assert.rejects(mac.run({ view: macView, app, x: 0, y: 0, ...input }))
    await assert.rejects(win.run({ view: winView, x: 0, y: 0, ...input }))
  }
  const text = 'a'.repeat(23) + '😀中文\nCafe\u0301'
  await mac.run({ view: macView, app, action: 'type', text })
  await win.run({ view: winView, action: 'type', text })
  for (const { requests } of [mac, win]) {
    assert.equal(requests.length, 2)
    assert.equal(requests[1].text, text)
  }
})

test('apps lists running bundle IDs without asking for approval', async t => {
  const s = session(t, { invoke: async request => {
    assert.equal(request.action, 'apps')
    return { apps: [
      { bundleId: 'invalid id', name: 'Invalid', active: false, windows: 0, recent: true },
      { bundleId: 'com.apple.TextEdit', name: 'TextEdit', active: true, windows: 1 },
      { bundleId: 'com.example.Editor', name: 'Example\r\n\u202eEditor', active: false, windows: 0 },
    ] }
  } }, false)
  const result = await s.run({ action: 'apps' })
  assert.equal(textOf(result), '运行中的应用：\n- com.apple.TextEdit · TextEdit · 1 个窗口 · 前台\n- com.example.Editor · Example Editor · 0 个窗口')
  assert.deepEqual(s.approvals, [])
})

test('apps labels recent-only results after filtering invalid running entries', async t => {
  const s = session(t, { invoke: async () => ({ apps: [
    { bundleId: 'bad id', name: 'Invalid', active: true, windows: 1 },
    { bundleId: app, name: 'Editor', active: false, windows: 0, recent: true },
  ] }) })
  assert.equal(textOf(await s.run({ action: 'apps' })), `最近使用的应用：\n- ${app} · Editor · 最近使用`)
})

test('permission grant is reported as a retryable state', async t => {
  const s = session(t, { invoke: async () => {
    throw Object.assign(new Error('已请求系统权限，请允许。'), { code: 'permissions_pending' })
  } })
  await assert.rejects(s.run(open), /再次调用 computer_use，不要结束回合/)
  assert.deepEqual(s.approvals, [[app, provider]])
})

test('missing system permissions point to the local control settings', async t => {
  const s = session(t, { invoke: async () => {
    throw Object.assign(new Error('请在系统设置中允许屏幕录制。'), { code: 'screen_denied' })
  } })
  await assert.rejects(s.run(open), /本机控制/)
  assert.deepEqual(s.approvals, [[app, provider]])
})

test('invalid native readbacks are rejected and leave no usable input frame', async t => {
  let opened = 0
  const s = session(t, { invoke: async request => {
    if (request.action === 'open') return reply(++opened)
    if (request.action === 'inspect') return reply(2, app, [{ ...root(), id: 0 }, { ...save(), id: 0 }])
    return reply(3, app, [])
  } })
  const view = viewOf(await s.run(open))
  await assert.rejects(s.run({ action: 'inspect', app }), /无障碍树/)
  await assert.rejects(s.run({ action: 'key', app, key: 'Return', view }), /截图凭据/)
  const key = { action: 'key', app, key: 'Return', view: viewOf(await s.run(open)) }
  await assert.rejects(s.run(key), /无障碍树/)
  await assert.rejects(s.run(key), /截图凭据/)
  assert.deepEqual(s.requests.map(request => request.action), ['open', 'inspect', 'open', 'key'])
})

test('macOS discards the previous view if a new open fails', async t => {
  let attempts = 0
  const s = session(t, { invoke: async () => {
    if (++attempts === 2) throw new Error('failed to activate')
    return reply(attempts)
  } })
  const view = viewOf(await s.run(open))
  await assert.rejects(s.run(open), /failed to activate/)
  await assert.rejects(s.run({ action: 'click', app, index: 1, view }), /截图凭据/)
  assert.equal(attempts, 2)
})

test('macOS reuses only this turn’s authorized app for omitted bundle IDs', async t => {
  const s = session(t)
  await assert.rejects(s.run({ action: 'open' }), /Bundle ID/)
  const view = viewOf(await s.run(open))
  await assert.rejects(s.run({ action: 'click', app: '', index: 1, view }), /Bundle ID/)
  const click = { action: 'click', index: 1, view }
  await s.run(click)
  await assert.rejects(s.run(click), /截图凭据/)
  await s.run({ action: 'inspect' })
  assert.deepEqual(s.requests.map(r => [r.action, r.app]), [['open', app], ['click', app], ['inspect', app]])
  assert.deepEqual(s.approvals, [[app, provider]])
  s.turn.abort()
  const next = session(t)
  await assert.rejects(next.run({ action: 'open' }), /Bundle ID/)
  assert.deepEqual(next.requests, [])
})

test('switching apps requires separate approval and invalidates the previous view', async t => {
  const s = session(t, { authorize: async id => { if (id === 'com.example.Blocked') throw new Error('declined') } })
  const view = viewOf(await s.run(open))
  await assert.rejects(s.run({ action: 'key', key: 'Return', app: other, view }), /已授权的应用/)
  await s.run({ ...open, app: other })
  await assert.rejects(s.run({ action: 'click', index: 1, view }), /截图凭据/)
  await s.run(open)
  await assert.rejects(s.run({ ...open, app: 'com.example.Blocked' }), /declined/)
  assert.deepEqual(s.requests, [open, { ...open, app: other }, open])
  assert.deepEqual(s.approvals, [[app, provider], [other, provider], ['com.example.Blocked', provider]])
})

test('screenshot-only observations invalidate indices until the next full tree', async t => {
  const s = session(t)
  const result = await s.run({ ...open, output: 'ax' })
  assert.equal(imageOf(result), undefined)
  const screenshot = await s.run({ action: 'inspect', output: 'screenshot' })
  assert.ok(imageOf(screenshot))
  assert.doesNotMatch(textOf(screenshot), /AXButton/)
  await assert.rejects(s.run({ action: 'click', view: viewOf(screenshot), index: 1 }), /索引已失效/)
  assert.match(textOf(await s.run({ action: 'inspect' })), /AXButton/)
})

test('parallel attempts are rejected, not queued, and ownership lasts until turn end', async t => {
  let approve!: () => void
  const pending = new Promise<void>(resolve => { approve = resolve })
  const first = session(t, { authorize: () => pending }), second = session(t)
  const opening = first.run(open)
  await assert.rejects(first.run(open), /正在进行/)
  await assert.rejects(second.run(open), /正在进行/)
  assert.deepEqual(first.requests, [])
  approve()
  await opening
  await assert.rejects(second.run(open), /正在进行/)
  assert.deepEqual(first.approvals, [[app, provider]])
  assert.deepEqual(first.requests, [open])
  assert.deepEqual(second.approvals, [])
  assert.deepEqual(second.requests, [])
  first.turn.abort()
  await second.run(open)
  assert.deepEqual(second.requests, [open])
})

test('aborting a turn keeps ownership until its in-flight helper has stopped', async t => {
  let stopped!: () => void
  const closing = new Promise<void>(resolve => { stopped = resolve })
  let started!: () => void
  const running = new Promise<void>(resolve => { started = resolve })
  const first = session(t, { async invoke() { started(); await closing; return reply(1) } })
  const second = session(t)
  const opening = first.run(open)
  await running
  first.turn.abort()
  try {
    await assert.rejects(second.run(open), /正在进行/)
    assert.deepEqual(second.approvals, [])
  } finally { stopped(); await assert.rejects(opening, { name: 'AbortError' }) }
  await second.run(open)
})

test('a text-only model cannot open a window but can list apps', async t => {
  const s = session(t, {}, false)
  await assert.rejects(s.run(open), /支持图片/)
  assert.deepEqual(s.approvals, [])
  assert.deepEqual(s.requests, [])
})

test('denial blocks retries for that session but releases other sessions', async t => {
  const s = session(t, { async authorize() { throw new Error('user declined') } })
  await assert.rejects(s.run(open), /user declined/)
  await assert.rejects(s.run(open), /授权已拒绝/)
  assert.deepEqual(s.approvals, [[app, provider]])
  assert.deepEqual(s.requests, [])
  await session(t).run(open)
})

test('abort before dispatch prevents native work even if authorization resolves', async t => {
  const stop = new AbortController()
  const s = session(t, { async authorize() { stop.abort() } })
  await assert.rejects(s.run(open, AbortSignal.abort()), { name: 'AbortError' })
  assert.deepEqual(s.approvals, [])
  await assert.rejects(s.run(open, stop.signal), { name: 'AbortError' })
  assert.deepEqual(s.approvals, [[app, provider]])
  assert.deepEqual(s.requests, [])
})

test('abort at native completion discards the observation and consumes the old frame', async t => {
  const stop = new AbortController()
  const s = session(t, { async invoke(request, signal) {
    if (request.action === 'click') {
      stop.abort()
      assert.ok(signal.aborted)
    }
    return reply(1)
  } })
  const view = viewOf(await s.run(open))
  const click = { action: 'click', app, view, x: 0, y: 0 }
  await assert.rejects(s.run(click, stop.signal), { name: 'AbortError' })
  await assert.rejects(s.run(click), /已取消/)
  await assert.rejects(s.run({ action: 'inspect', app }), /已取消/)
  assert.deepEqual(s.requests.map(request => request.action), ['open', 'click'])
})

test('Windows targets a process image name and refuses paths or other apps', async t => {
  const turn = new AbortController()
  t.after(() => turn.abort())
  type WindowsRequest = Parameters<NonNullable<Deps['invokeWindows']>>[0]
  const requests: WindowsRequest[] = []
  const [tool] = createDesktopTools(provider, true, turn.signal, {
    platform: 'win32',
    async authorize() {},
    invokeWindows: async request => {
      requests.push(request)
      return { frame: { app: request.app, pid: 17, windowId: 42, x: 12, y: 20, width: 50, height: 40,
        pixelWidth: 100, pixelHeight: 80, capturedAt: 1, sha256: 'a'.repeat(64), fingerprint: Array(256).fill(0) },
      image: 'iVBORw0KGgo1' }
    },
  })
  const notepad = 'notepad.exe'
  const run = (input: Record<string, unknown>) => tool.execute('test', input as never)
  const view = viewOf(await run({ action: 'open', app: notepad }))
  for (const bad of ['C:\\Windows\\notepad.exe', 'notepad.exe ', '.', '..', 'note pad\x01']) {
    await assert.rejects(run({ action: 'inspect', app: bad }), /进程名/)
  }
  await assert.rejects(run({ action: 'inspect', app: 'mspaint.exe' }), /已授权的应用/)
  await run({ action: 'click', app: notepad, view, x: 99, y: 79 })
  assert.deepEqual(requests.map(request => request.action), ['open', 'click'])
  assert.equal(requests[1].x, 99)
  assert.equal(requests[1].frame?.windowId, 42)
})

function windowsSession(t: TestContext) {
  const turn = new AbortController()
  t.after(() => turn.abort())
  const requests: Parameters<NonNullable<Deps['invokeWindows']>>[0][] = []
  const [tool] = createWindowsDesktopTools(provider, true, turn.signal, {
    async authorize() {},
    async invoke(request) {
      requests.push(request)
      return { frame: reply(requests.length, request.app).frame!, image: 'iVBORw0KGgo1' }
    },
  })
  const run = async (input: Record<string, unknown>) => viewOf(await tool.execute('test', { app: 'editor.exe', ...input } as never))
  return { requests, run }
}

test('Windows keys support one chord, timed holds and single-use frames', async t => {
  const { requests, run } = windowsSession(t)
  let view = await run({ action: 'open' })
  for (const [key, codes] of [['w', [87]], ['Shift+D', [16, 68]], ['Ctrl+Shift+S', [17, 16, 83]],
    ['F13', [124]], ['F24', [135]], ['kp_0', [96]], ['kp_9', [105]], ['kp_divide', [111]], ['menu', [93]],
    ['Ctrl+?', [17, 16, 191]], ['ctrl+kp_enter', [17, 13]], ['enter', [13]], ['Ctrl++', [17, 16, 187]], ['shift+plus', [16, 187]], ['new', [17, 78]], ['tab', [9]], ['1', [49]], ['F12', [123]], ['alt+left', [18, 37]], ['space', [32]]] as const) {
    const holdMs = key === 'w' ? 800 : undefined
    const used = view
    view = await run({ action: 'key', key, holdMs, view })
    assert.deepEqual(requests.at(-1)?.codes, codes)
    assert.equal(requests.at(-1)?.keypadEnter, key === 'ctrl+kp_enter' ? true : undefined)
    assert.equal(requests.at(-1)?.holdMs, holdMs)
    await assert.rejects(run({ action: 'key', key, view: used }), /截图凭据/)
  }
})

test('Windows pointer actions carry coordinates, modifiers, button and scroll units', async t => {
  const { requests, run } = windowsSession(t)
  let view = await run({ action: 'open' })
  for (const action of [{ action: 'move' }, { action: 'click', button: 'right', count: 1 },
    { action: 'click', button: 'left', count: 2, modifier: 'ctrl' }, { action: 'click', button: 'middle', count: 1, holdMs: 3000 },
    { action: 'click', button: 'x1', count: 1, modifier: 'alt' }, { action: 'click', button: 'left', count: 3 },
    { action: 'drag', button: 'x2', toX: 1, toY: 1 }, { action: 'drag', button: 'right', toX: 99, toY: 79 }, { action: 'scroll', direction: 'down', ticks: 3 },
    { action: 'scroll', direction: 'left', ticks: 1, modifier: 'shift' }]) {
    view = await run({ ...action, view, x: 0, y: 0 })
    const { frame, ...sent } = requests.at(-1)!
    assert.equal(frame?.windowId, 42)
    assert.deepEqual(sent, { ...action, app: 'editor.exe', x: 0, y: 0 })
  }
})

test('Windows rejects bad holds, out-of-frame endpoints, sequences and system switching before dispatch', async t => {
  const { requests, run } = windowsSession(t)
  const view = await run({ action: 'open' })
  for (const key of ['w+a', 'w,w', 'shift+shift+d', 'win+r', 'alt+tab', 'alt+F4', 'ctrl+esc', 'ctrl+shift+escape', 'F25', 'ctrl+', 'ctrl+alt+delete', '']) {
    await assert.rejects(run({ action: 'key', view, key }), /按键/)
  }
  for (const holdMs of [-1, 0, 1.5, 3001, NaN]) await assert.rejects(run({ action: 'key', key: 'w', holdMs, view }), /holdMs/)
  for (const input of [{ action: 'click', button: 'other' }, { action: 'click', count: 2, holdMs: 5 },
    { action: 'click', count: 4 }, { action: 'move', x: 100 }, { action: 'drag', toX: 30, toY: 80 },
    { action: 'scroll', direction: 'up', ticks: 21 }, { action: 'scroll', direction: 'bad' }, { action: 'drag' }]) {
    await assert.rejects(run({ view, x: 0, y: 0, ...input }))
  }
  assert.equal(requests.length, 1)
  await run({ action: 'click', view, x: 0, y: 0 })
  assert.equal(requests[1].button, 'left')
  assert.equal(requests[1].count, 1)
})

test('Windows waits for capture readiness and only animates confirmed clicks', async t => {
  const turn = new AbortController()
  t.after(() => turn.abort())
  const events: string[] = []
  let rejectClick = true
  const [tool] = createWindowsDesktopTools(provider, true, turn.signal, {
    async authorize() {},
    overlay: () => ({ write: line => { events.push(line) }, async end() {},
      async prepareCapture() { await Promise.resolve(); events.push('ready') } }),
    async invoke(req) {
      events.push(req.action)
      if (req.action === 'click' && rejectClick) throw new Error('stale')
      return { frame: { app: req.app, pid: 1, windowId: 2, x: 0, y: 0, width: 100, height: 100,
        pixelWidth: 50, pixelHeight: 50, capturedAt: 1, sha256: 'a'.repeat(64) }, image: 'iVBORw0KGgo1' }
    },
  })
  const run = (input: Record<string, unknown>) => tool.execute('test', { app: 'notepad.exe', ...input } as never)
  const view = viewOf(await run({ action: 'open' }))
  await assert.rejects(run({ action: 'click', view, x: 7, y: 8 }), /stale/)
  rejectClick = false
  const fresh = viewOf(await run({ action: 'inspect' }))
  await run({ action: 'click', view: fresh, x: 7, y: 8 })
  assert.deepEqual(events, ['open', 'display 50 50', 'ready', 'click', 'resume',
    'ready', 'inspect', 'display 50 50', 'ready', 'click', 'click 15 17'])
})

test('macOS shows one window indicator per turn and closes it with the turn', async t => {
  const events: string[] = []
  let started = 0, ended = 0
  const { run, turn } = session(t, {
    overlay: () => { started++; return { write: line => { events.push(line) }, async end() { ended++ } } },
    invoke: async request => {
      if (request.action === 'apps') return { apps: [] }
      const observed = reply(1, request.app ?? app)
      // The same app can present a different window after open.
      if (request.action !== 'open') observed.frame!.windowId = 43
      return observed
    },
  })
  await run({ action: 'apps' })
  assert.deepEqual(events, [], 'listing apps alone never marks a window')
  viewOf(await run(open))
  const fresh = viewOf(await run({ action: 'inspect', app }))
  await run({ action: 'click', app, view: fresh, index: 1 })
  assert.deepEqual(events, ['track 17 42', 'track 17 43', 'track 17 43'])
  assert.equal(started, 1)
  turn.abort()
  assert.equal(ended, 1)
})

test('cancelling an apps query ends the current indicator before another session opens', async t => {
  const cancel = new AbortController()
  let ended = 0
  const first = session(t, {
    overlay: () => ({ write() {}, async end() { ended++ } }),
    async invoke(request) {
      if (request.action !== 'apps') return reply(1)
      cancel.abort()
      return { apps: [] }
    },
  })
  await first.run(open)
  await assert.rejects(first.run({ action: 'apps', holdMs: 100 }), /holdMs/)
  await assert.rejects(first.run({ action: 'apps' }, cancel.signal), { name: 'AbortError' })
  await session(t).run(open)
  assert.equal(ended, 1)
  first.turn.abort()
  assert.equal(ended, 1)
})

test('macOS never marks a window the user has not approved', async t => {
  const turn = new AbortController()
  t.after(() => turn.abort())
  let started = 0
  const [tool] = createDesktopTools(provider, true, turn.signal, {
    platform: 'darwin',
    overlay: () => { started++; return { write() {}, async end() {} } },
    authorize: async () => { throw new Error('denied') },
    invoke: async () => reply(1),
  })
  await assert.rejects(tool.execute('test', { action: 'open', app } as never), /denied/)
  assert.equal(started, 0)
})

test('an unsupported desktop platform installs no desktop tool', () => {
  const turn = new AbortController()
  const tools = createDesktopTools(provider, true, turn.signal, {
    platform: 'linux', authorize() { throw new Error('no') }, invoke() { throw new Error('no') },
  })
  assert.deepEqual(tools, [])
})
