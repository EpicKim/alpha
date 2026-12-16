import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import photon from '@silvia-odwyer/photon-node'
import { createDesktopTools } from './desktop-control'
import { verdict } from './desktop-input'
import type { DriverRequest, DriverReply } from './desktop-native'
import { desktopPreview } from './desktop-preview'

const app = 'com.example.Editor', other = 'com.example.Other', provider = 'Test provider'
const capture = { action: 'capture', app }
const png = new photon.PhotonImage(new Uint8Array(100 * 80 * 4).fill(255), 100, 80)
const image = Buffer.from(png.get_bytes()).toString('base64')
png.free()
const bounds = { x: -100, y: 120, width: 50, height: 40 }
const apps = [{ name: '编辑器', bundle_id: app, pid: 17, running: true }, { name: 'Other', bundle_id: other, pid: 27, running: true }]
const windows = [{ pid: 17, window_id: 41, z_index: 0, bounds }, { pid: 17, window_id: 42, z_index: 1, bounds }, { pid: 27, window_id: 43, bounds }]
const step = { action: 'click', element: 1 }

type Deps = NonNullable<Parameters<typeof createDesktopTools>[3]>
function session(t: TestContext, options: Omit<Deps, 'invoke'> & {
  images?: boolean; respond?: (req: DriverRequest) => Promise<DriverReply | undefined> | DriverReply | undefined
} = {}) {
  const requests: DriverRequest[] = [], approvals: string[] = []
  const turn = new AbortController()
  t.after(() => turn.abort())
  let n = 0
  const [tool] = createDesktopTools(provider, options.images !== false, turn.signal, {
    platform: 'darwin', ...options,
    async authorize(id, recipient, signal, focus) {
      assert.equal(recipient, provider)
      approvals.push(focus ?? id)
      await options.authorize?.(id, recipient, signal, focus)
    },
    async invoke(req) {
      requests.push(req)
      const response = await options.respond?.(req)
      if (response) return response
      const { action, args } = req
      if (action === 'list_apps') return { data: { apps } }
      if (action === 'list_windows') return { data: { windows } }
      if (action !== 'get_window_state') return { data: { effect: 'confirmed', route: 'accessibility', evidence: [{ kind: 'value_readback' }] } }
      const token = 's' + (++n).toString(16).padStart(8, '0')
      return { image, data: { pid: args.pid, window_id: args.window_id, window_bounds: bounds, snapshot_id: token,
        screenshot_width: 100, screenshot_height: 80, capture_id: 'c' + n,
        elements: [{ element_index: 0, element_token: `${token}:0`, role: 'AXWindow', depth: 0 },
          { element_index: 1, element_token: `${token}:1`, role: 'AXButton', label: 'Save', depth: 1, frame: { x: -90, y: 130, w: 10, h: 10 }, screenshot_frame: { x: 18, y: 16, w: 20, h: 20 } },
          { element_index: 2, element_token: `${token}:2`, role: 'AXTextField', value: 'hi', depth: 1, screenshot_frame: { x: 60, y: 20, w: 20, h: 20 } }] } }
    },
  })
  const run = async (input: Record<string, unknown>, signal?: AbortSignal) => {
    const result = await tool.execute('id', input as never, signal)
    const text = result.content.find(item => item.type === 'text')!.text
    return { view: text.match(/^view: (\S+)$/m)?.[1], text, image: result.content.find(item => item.type === 'image')?.data }
  }
  return { requests, approvals, run, turn, inputs: () => requests.filter(r => !['list_apps', 'list_windows', 'get_window_state'].includes(r.action)) }
}

test('discovery authorizes window titles, resolves localized names and never falls through to another app', async t => {
  const s = session(t)
  assert.match((await s.run({ action: 'list_apps' })).text, /编辑器/)
  assert.deepEqual(s.approvals, [])
  const list = await s.run({ action: 'list_windows', app: '编辑器' })
  assert.match(list.text, /42/)
  assert.doesNotMatch(list.text, /43/)
  assert.deepEqual(s.approvals, [app])
  const { view } = await s.run({ ...capture, window_id: 41 })
  assert.equal(s.requests.at(-1)?.args.window_id, 41)
  await assert.rejects(s.run({ ...step, view, window_id: 42 }), /不一致/)
  await assert.rejects(s.run({ ...capture, window_id: 43 }), /不可用/)
  await assert.rejects(s.run({ ...step, view }))
  await s.run({ ...capture, app: other })
  assert.deepEqual(s.approvals, [app, other])
  assert.equal(s.requests.at(-1)?.args.pid, 27)
  assert.deepEqual(s.inputs(), [])
})

test('named capture opens installed VS Code once after approval and waits for its window before input', async t => {
  const bundle_id = 'com.microsoft.VSCode'
  let approved = false, started = false, ready = false
  const s = session(t, {
    async authorize(id) { assert.equal(id, bundle_id); approved = true },
    respond({ action, args }) {
      if (action === 'list_apps') return { data: { apps: [{ name: 'Code', bundle_id, running: started, pid: started ? 17 : 0 }] } }
      if (action === 'launch_app') {
        assert.ok(approved && !started)
        assert.deepEqual(args, { bundle_id })
        started = true
        return { data: { bundle_id, pid: 17, windows: [] } }
      }
      if (action === 'list_windows' && !ready) {
        ready = true
        return { data: { windows: [windows[2]] } }
      }
      return undefined
    },
  })
  assert.equal(JSON.parse((await s.run({ action: 'list_apps' })).text).apps[0].running, false)
  assert.deepEqual(JSON.parse((await s.run({ action: 'list_windows', app: 'VS Code' })).text), { app: bundle_id, running: false, windows: [] })
  assert.equal(started, false)
  await assert.rejects(s.run({ action: 'capture', app: bundle_id, window_id: 42 }), /未运行/)
  const { view } = await s.run({ action: 'capture', app: 'vscode' })
  const next = await s.run({ action: 'key', keys: 'cmd+n', view })
  const text = 'function bubbleSort(a) {\n  // 冒泡排序\n}'
  await s.run({ action: 'type', text, view: next.view })
  assert.deepEqual(s.inputs(), [
    { action: 'launch_app', args: { bundle_id } },
    { action: 'hotkey', args: { pid: 17, window_id: 42, keys: ['cmd', 'n'] } },
    { action: 'type_text', args: { pid: 17, window_id: 42, text } },
  ])
})

test('focus_app reopens a windowless process, but a pinned capture cannot relaunch it', async t => {
  let reopened = false
  const s = session(t, { respond({ action }) {
    if (action === 'list_windows' && !reopened) return { data: { windows: [] } }
    if (action === 'launch_app') reopened = true
    return undefined
  } })
  await assert.rejects(s.run({ ...capture, pid: 17 }), /窗口不可用/)
  assert.equal(reopened, false)
  await s.run({ action: 'focus_app', app })
  assert.deepEqual(s.inputs(), [{ action: 'launch_app', args: { bundle_id: app } }])
})

test('ambiguous stacking needs an explicit window; a vanished target never falls back to another window', async t => {
  let current = windows.map(w => ({ ...w, z_index: null }))
  const s = session(t, { respond: r => r.action === 'list_windows' ? { data: { windows: current } } : undefined })
  await assert.rejects(s.run(capture), /window_id/)
  await s.run({ ...capture, window_id: 41 })
  current = current.filter(w => w.window_id !== 41)
  await assert.rejects(s.run({ action: 'capture' }), /窗口/)
  await assert.rejects(s.run({ action: 'capture' }), /窗口/)
  assert.deepEqual(s.requests.filter(r => r.action === 'get_window_state').map(r => r.args.window_id), [41])
})

test('SoM and element tokens follow the exact window; re-observation rotates both view and element tokens', async t => {
  const s = session(t)
  const first = await s.run(capture)
  assert.match(first.text, /\[1\] AXButton "Save" @28,26/)
  assert.ok(first.image && first.image !== image)
  await assert.rejects(s.run({ ...step, view: first.view, coordinate: [1, 1] }), /二选一/)
  await assert.rejects(s.run({ ...step, view: first.view, element: 9 }), /元素/)
  const second = await s.run({ ...step, view: first.view })
  assert.equal(second.image, undefined)
  assert.match(second.text, /done/)
  assert.notEqual(second.view, first.view)
  await assert.rejects(s.run({ ...step, view: first.view }), /凭据/)
  await s.run({ ...step, view: second.view, action: 'right_click' })
  assert.deepEqual(s.inputs(), [
    { action: 'click', args: { pid: 17, window_id: 42, element_token: 's00000001:1', button: 'left' } },
    { action: 'click', args: { pid: 17, window_id: 42, element_token: 's00000002:1', button: 'right' } },
  ])
})

test('vision uses a bound capture ID and cannot use indices, AX neither requests nor returns pixels', async t => {
  const s = session(t)
  const vision = await s.run({ ...capture, mode: 'vision' })
  assert.equal(vision.image, image)
  assert.equal(s.requests.at(-1)?.args.include_accessibility_tree, false)
  await assert.rejects(s.run({ ...step, view: vision.view }), /元素/)
  for (const coordinate of [[1, 80], [-1, 2], [100, 10], [1.5, 3]]) await assert.rejects(s.run({ action: 'click', coordinate, view: vision.view }), /坐标/)
  const ax = await s.run({ action: 'click', coordinate: [99, 79], view: vision.view, mode: 'ax' })
  assert.equal(s.inputs()[0].args.capture_id, 'c1')
  assert.equal(s.requests.at(-1)?.args.include_screenshot, false)
  assert.equal(ax.image, undefined)
  await assert.rejects(s.run({ action: 'click', coordinate: [0, 0], view: ax.view }), /坐标/)
  s.turn.abort()
  const text = session(t, { images: false })
  await assert.rejects(text.run({ ...capture, mode: 'vision' }), /不支持图片/)
  assert.equal((await text.run(capture)).image, undefined)
})

test('input actions map to Cua verbs and validate gestures before dispatch', async t => {
  const s = session(t)
  let { view } = await s.run(capture)
  for (const keys of ['w+a', 'ctrl+esc', 'shift+shift+d', 'alt+tab', 'cmd+tab', 'ctrl+alt+delete', '']) await assert.rejects(s.run({ action: 'key', keys, view }), /按键/)
  await assert.rejects(s.run({ action: 'type', text: 'bad\0', view }))
  const next = async (input: Record<string, unknown>) => {
    view = (await s.run({ ...input, view })).view
    return s.inputs().at(-1)!
  }
  assert.deepEqual((await next({ action: 'key', keys: 'super++' })).args.keys, ['cmd', 'shift', '='])
  assert.equal((await next({ action: 'key', keys: 'Return' })).action, 'press_key')
  assert.equal((await next({ action: 'type', element: 2, text: '中文😀' })).args.text, '中文😀')
  assert.equal((await next({ action: 'set_value', element: 2, value: '' })).args.value, '')
  assert.equal((await next({ action: 'scroll', element: 1 })).args.amount, 3)
  assert.deepEqual((await next({ action: 'drag', from_element: 1, to_element: 2 })).args,
    { pid: 17, window_id: 42, from_x: 28, from_y: 26, to_x: 70, to_y: 30 })
  assert.equal((await next({ action: 'double_click', element: 1 })).action, 'double_click')
  assert.equal((await next({ action: 'middle_click', element: 1, capture_after: false })).args.button, 'middle')
  assert.equal(view, undefined)
})

test('confirmation wins over escalation, and only zero delivery recommends set_value', () => {
  const classify = (data: Record<string, unknown>) => verdict('type_text', { data })
  assert.equal(classify({}).decision, 'verify_fresh_state')
  const escalation = { target: 'foreground', reason: 'delivery_failed' }
  assert.equal(classify({ effect: 'confirmed', escalation }).decision, 'done')
  assert.equal(classify({ effect: 'partial', delivery: { mode: 'background', delivered_count: 2 }, escalation }).decision, 'verify_fresh_state')
  assert.equal(classify({ effect: 'indeterminate', code: 'type_text_synthesis_budget_exceeded' }).decision, 'verify_fresh_state')
  assert.equal(classify({ effect: 'refused', error: { code: 'background_unavailable' }, escalation }).ok, false)
  const failure = verdict('click', { failed: true, data: { code: 'background_unavailable', escalation: { recommended: 'foreground' } } })
  assert.equal(failure.decision, 'escalate')
  assert.equal(failure.recommended, 'foreground')
  assert.equal(classify({ effect: 'unverifiable', code: 'other' }).decision, 'verify_fresh_state')
  const zero = { code: 'type_text_incomplete', requested_chars: 10, delivered_chars: 0 }
  const empty = classify(zero), partial = classify({ ...zero, delivered_chars: 2 })
  assert.equal(empty.decision, 'escalate')
  assert.equal(empty.recommended, 'set_value')
  assert.equal(partial.decision, 'verify_fresh_state')
})

test('foreground is never an automatic retry and requires its own one-time approval', async t => {
  const s = session(t, { respond: req => req.action === 'click' ? { data: { effect: 'suspected_noop', escalation: { target: 'foreground', reason: 'suspected_noop' } } } : undefined })
  const { view } = await s.run(capture)
  const front = { ...step, delivery_mode: 'foreground' }
  await assert.rejects(s.run({ ...front, view }), /前台/)
  const result = await s.run({ ...step, view })
  assert.match(result.text, /escalate/)
  assert.equal(s.inputs().length, 1)
  assert.equal(s.inputs()[0].args.delivery_mode, undefined)
  await assert.rejects(s.run({ ...front, view: result.view, element: 2 }), /前台/)
  await assert.rejects(s.run({ ...front, view: result.view, bring_to_front: true }), /前台/)
  const next = await s.run({ ...front, view: result.view })
  assert.deepEqual(s.approvals, [app, 'transient'])
  assert.equal(s.inputs()[1].args.delivery_mode, 'foreground')
  await assert.rejects(s.run({ ...front, view: next.view }), /前台/)
})

test('a structured refusal with a successful transport still revokes permission', async t => {
  const s = session(t, { respond: req => req.action === 'click'
    ? { data: { effect: 'refused', route: 'accessibility', error: { code: 'permission_denied' } } } : undefined })
  const { view } = await s.run(capture)
  await assert.rejects(s.run({ ...step, view }), /permission_denied/)
  await assert.rejects(s.run(capture), /取消/)
  assert.equal(s.inputs().length, 1)
})

test('persistent focus is bound to the named app and current user direction, not the first app', async t => {
  let user = { text: '请把编辑器切到前台，然后打开其他应用' }
  const s = session(t, { userRequest: () => user })
  const front = { action: 'focus_app', app, raise_window: true }
  await assert.rejects(s.run({ ...front, app: other }), /前台/)
  await s.run(front)
  assert.deepEqual(s.approvals, [app, 'persistent'])
  assert.deepEqual(s.inputs(), [{ action: 'bring_to_front', args: { pid: 17, window_id: 42 } }])
  for (const text of ['不要切到前台', '为什么又是foreground？默认应该是后台', '前台操作是什么意思？', '我没让你切到前台', 'Do not bring the app to the front', '请写下以下文字：\n前台操作编辑器', '如果能后台就不要切到前台']) {
    user = { text }
    await assert.rejects(s.run(front), /前台/)
  }
  assert.equal(s.inputs().length, 1)
})

test('a new instruction during approval or activation stops the next input', async t => {
  let user = { text: '切到前台操作' }
  const s = session(t, { userRequest: () => user, respond: ({ action }) => {
    if (action === 'bring_to_front') user = { text: '只在后台操作' }
    return undefined
  } })
  const { view } = await s.run(capture)
  await assert.rejects(s.run({ ...step, view, delivery_mode: 'foreground', bring_to_front: true }), /已变化/)
  assert.deepEqual(s.inputs().map(i => i.action), ['bring_to_front'])
  assert.deepEqual(s.approvals, [app, 'transient', 'persistent'])
})

test('live preview uses display_only and cannot replace the snapshot', async t => {
  const events: string[] = []
  const s = session(t, { chatId: 'chat', overlay: () => ({ write(line) { events.push(line) }, async end() { events.push('end') } }) })
  const { view } = await s.run(capture)
  const preview = desktopPreview('chat', 'id')!
  assert.equal(typeof preview.source === 'function' && await preview.source(preview.signal), image)
  assert.equal(s.requests.at(-1)?.args.display_only, true)
  await s.run({ ...step, view })
  assert.equal(s.inputs()[0].args.element_token, 's00000001:1')
  assert.equal(preview.signal.aborted, true)
  s.turn.abort()
  assert.equal(desktopPreview('chat', 'id'), undefined)
  assert.deepEqual(events, ['track 17 42', 'track 17 42', 'end'])
})

test('lost follow-up capture keeps evidence and disarms input without replay', async t => {
  let delivered = false
  const s = session(t, { respond: ({ action }) => {
    if (action === 'click') delivered = true
    if (action === 'get_window_state' && delivered) return { image, data: { pid: 17, window_id: 41 } }
  } })
  const { view } = await s.run(capture)
  const result = await s.run({ ...step, view })
  assert.match(result.text, /done.*capture_error/)
  assert.equal(result.view, undefined)
  assert.equal(result.image, undefined)
  await assert.rejects(s.run({ ...step, view }), /凭据/)
  assert.equal(s.inputs().length, 1)
})

test('denial ends this session and releases ownership', async t => {
  const s = session(t, {
    authorize: async () => { throw new Error('denied') },
    respond: r => r.action === 'list_apps' ? { data: { apps: [{ ...apps[0], pid: 0, running: false }] } } : undefined,
  })
  await assert.rejects(s.run(capture), /denied/)
  await assert.rejects(s.run(capture), /授权已拒绝/)
  assert.deepEqual(s.requests.map(r => r.action), ['list_apps'])
  await session(t).run(capture)
})

test('aborting an in-flight call keeps the lock until the worker stops', async t => {
  let start!: () => void, stop!: () => void
  const started = new Promise<void>(resolve => { start = resolve })
  const stopped = new Promise<void>(resolve => { stop = resolve })
  const s = session(t, { async respond({ action }) {
    if (action === 'click') { start(); await stopped }
    return undefined
  } })
  const second = session(t)
  const { view } = await s.run(capture)
  const clicking = s.run({ ...step, view })
  await started
  await assert.rejects(s.run(capture), /正在进行/)
  s.turn.abort()
  await assert.rejects(second.run(capture), /正在进行/)
  stop()
  await assert.rejects(clicking, { name: 'AbortError' })
  await second.run(capture)
})

test('full screen reads are independently approved and never arm desktop or prior-window input', async t => {
  const s = session(t, { respond: ({ action }) => action === 'get_desktop_state' ? { image, data: {} } : undefined })
  const { view } = await s.run(capture)
  for (let i = 0; i < 2; i++) {
    const shot = await s.run({ action: 'capture', app: 'screen' })
    assert.equal(shot.view, undefined)
    assert.equal(shot.image, image)
    await assert.rejects(s.run({ ...step, view }))
  }
  assert.deepEqual(s.approvals, [app, 'screen', 'screen'])
  assert.equal(s.requests.filter(r => r.action === 'click').length, 0)
})

test('Windows and Linux use the same exact-target pipeline, without assuming a macOS bundle ID', async t => {
  for (const platform of ['win32', 'linux'] as const) {
    const entry = platform === 'win32' ? { name: 'Editor', launch_path: 'C:\\Apps\\Editor.exe' } : { name: 'Editor', bundle_id: 'org.example.Editor' }
    const s = session(t, { platform, respond: ({ action }) => action === 'list_apps' ? { data: { apps: [{ ...entry, pid: 17, running: true }] } } : undefined })
    const { view } = await s.run({ action: 'capture', pid: 17, window_id: 41 })
    await s.run({ ...step, view })
    assert.deepEqual(s.approvals, [platform === 'win32' ? 'editor.exe' : 'org.example.Editor'])
    assert.equal(s.inputs()[0].args.window_id, 41)
    s.turn.abort()
  }
})

test('a changed user request invalidates the prior view and preview before a new action', async t => {
  let user = { text: '编辑器' }
  const s = session(t, { chatId: 'change', userRequest: () => user })
  const { view } = await s.run(capture)
  const preview = desktopPreview('change', 'id')!
  user = { text: '换个任务' }
  assert.equal(typeof preview.source === 'function' && await preview.source(preview.signal), undefined)
  await assert.rejects(s.run({ ...step, view }), /凭据/)
  assert.equal(preview.signal.aborted, true)
  assert.deepEqual(s.inputs(), [])
})

test('a live process is insufficient when its window closed or resized before pixel input', async t => {
  let current = windows
  const s = session(t, { respond: r => r.action === 'list_windows' ? { data: { windows: current } } : undefined })
  const { view } = await s.run(capture)
  current = windows.map(w => ({ ...w, bounds: { ...w.bounds, width: 120 } }))
  await assert.rejects(s.run({ action: 'double_click', coordinate: [20, 20], view }), /尺寸/)
  const next = await s.run(capture)
  current = windows.filter(w => w.window_id !== 42)
  await assert.rejects(s.run({ ...step, view: next.view }), /窗口/)
  assert.deepEqual(s.inputs(), [])
})

test('background-only user instructions override escalation advice and prevent unauthorized cold launches', async t => {
  const user = { text: '只在后台操作' }
  const s = session(t, { userRequest: () => user, respond: req => {
    if (req.action === 'list_apps') return { data: { apps: [apps[0], { ...apps[1], running: false, pid: 0 }] } }
    if (req.action === 'click') return { data: { effect: 'suspected_noop', escalation: { target: 'foreground', reason: 'suspected_noop' } } }
    return undefined
  } })
  const { view } = await s.run(capture)
  const result = await s.run({ ...step, view })
  await assert.rejects(s.run({ ...step, view: result.view, delivery_mode: 'foreground' }), /前台/)
  await assert.rejects(s.run({ action: 'focus_app', app: other, raise_window: true }), /前台/)
  assert.deepEqual(s.inputs().map(i => i.action), ['click'])
  assert.deepEqual(s.approvals, [app])
})

test('a locked screen during preview disarms the session even when the preview closes', async t => {
  const s = session(t, { chatId: 'locked', respond: r => r.args.display_only ? { data: { degraded_reason: 'screen_locked' } } : undefined })
  const { view } = await s.run(capture)
  const preview = desktopPreview('locked', 'id')!
  assert.equal(typeof preview.source, 'function')
  if (typeof preview.source === 'function') await assert.rejects(preview.source(preview.signal), /screen_locked/)
  await assert.rejects(s.run({ ...step, view }), /取消/)
  assert.equal(preview.signal.aborted, true)
  assert.deepEqual(s.inputs(), [])
})
