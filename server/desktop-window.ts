import { createHash } from 'node:crypto'
import { win32 } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { Input } from './desktop-input'
import type { DriverReply, DriverRequest } from './desktop-native'

export type Invoke = (req: DriverRequest, signal: AbortSignal) => Promise<DriverReply>
export type Mode = 'som' | 'ax' | 'vision'
type App = { name: string; bundle_id?: string; launch_path?: string; pid: number; active: boolean; running: boolean }
type Rect = { x: number; y: number; width: number; height: number }
type Window = { pid: number; window_id: number; title: string; app_name?: string; bounds: Rect; layer?: number; z_index?: number | null; is_on_screen: boolean; on_current_space?: boolean }
export type Target = { app: string; pid: number; window_id: number }
type Frame = { x: number; y: number; w: number; h: number }
type Button = { label: string; x: number; y: number; windowFrame?: Frame }
type Element = { element_index?: number; role: string; subrole?: string; label?: string; depth: number; value?: string; actions?: string[]; element_token?: string;
  selected?: boolean; enabled?: boolean; frame?: Frame; screenshot_frame?: Frame }
export type Snapshot = { target: Target; width: number; height: number; bounds?: Rect; hash?: string; captureId?: string;
  elements: Map<number, { token: string; center?: number[]; button?: Button }>; lines: string[]; image?: string; note: string }
export type Call = (action: string, args: DriverRequest['args']) => Promise<DriverReply>
export const exact = ({ pid, window_id }: Target) => ({ pid, window_id })
const positive = (n: number) => Number.isSafeInteger(n) && n > 0
const clean = (s: string) => s.replace(/[\p{Cc}\p{Bidi_Control}\u2028\u2029]+/gu, ' ').trim().slice(0, 256)
const literal = (s: string) => JSON.stringify(clean(s))

// Cua 0.52 returns ActionResult.error for refused actions, distinct from
// the diagnostic envelopes on transport-level tool errors.
export function driverCode({ data, code }: DriverReply) {
  const error = data.error as { code?: string } | undefined
  const refusal = data.refusal as { code?: string } | undefined
  return error?.code ?? refusal?.code ?? code ?? data.code ?? data.reason_code
}

export function failure(reply: DriverReply) {
  const code = driverCode(reply) ?? reply.data.degraded_reason
  return Object.assign(new Error(reply.message || String(code ?? 'Cua Driver 未完成操作。')), { code })
}

export function discovery(platform: NodeJS.Platform, call: Call, signal: AbortSignal) {
  const id = (a: App) => {
    if (platform === 'win32') return win32.basename(a.launch_path || a.name).toLowerCase()
    return a.bundle_id || (platform === 'linux' ? a.name : '')
  }
  const matches = (a: App, name: string) => [id(a), a.name, a.launch_path, a.launch_path?.split('/').pop()?.replace(/\.app$/, '')]
    .some(s => s && s.toLowerCase() === name.toLowerCase())
  async function apps() {
    const result = await call('list_apps', {})
    if (result.failed || !Array.isArray(result.data.apps)) throw failure(result)
    const apps = (result.data.apps as App[]).filter(a => {
      if (!a?.name || typeof a.name !== 'string' || (a.running && !positive(a.pid))) return false
      const app = id(a)
      return app && app.length <= 255 && (platform === 'win32' ? /^[^\\/:*?"<>|\p{Cc}\p{Bidi_Control}]+\.exe$/u.test(app) : /^[\w.-]+$/.test(app))
    })
    if (!apps.length) throw new Error('没有发现应用，请检查桌面会话和辅助功能权限。')
    return apps
  }
  async function resolve(name?: string, pid?: number) {
    const all = await apps()
    // Never infer a privileged shell target from a user-controlled window title.
    const shell = platform === 'darwin' ? ['com.apple.finder'] : platform === 'win32' ? ['explorer.exe'] : ['org.gnome.Nautilus', 'org.kde.plasmashell', 'xfdesktop']
    // macOS can report the executable name (Code) instead of the product
    // name. Match an entire bundle suffix (VSCode), never a substring.
    const alias = platform === 'darwin' && name && !name.includes('.') ? `.${name.replaceAll(' ', '').toLowerCase()}` : undefined
    const found = all.filter(a => {
      if (pid && pid !== a.pid) return false
      if (name === 'desktop') return a.running && shell.includes(id(a))
      if (name) return matches(a, name) || (alias && id(a).toLowerCase().endsWith(alias))
      return a.running && pid === a.pid
    })
    const byId = found.filter(a => id(a) === name)
    const choices = byId.length ? byId : found
    if (!choices.length) throw new Error('未找到目标应用，请用 list_apps 核对应用名称和进程。')
    if (new Set(choices.map(id)).size !== 1) throw new Error('应用名不唯一，请指定应用标识或 pid。')
    return id(choices[0])
  }
  async function processFor(app: string, pid?: number) {
    const running = (await apps()).filter(a => id(a) === app && a.running && positive(a.pid) && (!pid || pid === a.pid))
    if (new Set(running.map(a => a.pid)).size > 1) throw new Error('该应用有多个进程，请指定 pid。')
    return running[0]
  }
  async function verify(target: Target, pixelBounds?: Rect) {
    const current = await processFor(target.app, target.pid)
    if (!current) throw new Error('目标进程已变化，请重新选择应用。')
    const window = (await windows(target.pid)).find(w => w.window_id === target.window_id)
    if (!window) throw new Error('目标窗口已关闭或不可用，请重新 capture。')
    if (pixelBounds && (Math.abs(window.bounds.width - pixelBounds.width) > 1 || Math.abs(window.bounds.height - pixelBounds.height) > 1)) {
      throw new Error('窗口尺寸已变化，请重新 capture。')
    }
    return window
  }
  async function raise(target: Target) {
    const raised = await call('bring_to_front', exact(target))
    const d = raised.data
    if (d.error || d.refusal || d.status === 'refused' || d.effect === 'refused') throw failure(raised)
    if (!raised.failed && d.verified !== false && d.activated !== false && d.status !== 'partial' && d.effect !== 'partial') return

    // Focus and pointer hit-testing are separate on macOS. Even a full-size
    // click-through layer counts as a front window to WindowServer.
    const effect = d.exact_window_effect as { focused?: boolean; target_visible_ordinary?: boolean; front_in_process_on_display?: boolean } | undefined
    const observed = d.observed as { focused_window_id?: number; frontmost_pid?: number } | undefined
    if (platform !== 'darwin' || driverCode(raised) !== 'bring_to_front_exact_window_unverified' || d.status !== 'partial' ||
      d.pid !== target.pid || d.window_id !== target.window_id || d.process_activated !== true || d.request_accepted !== true ||
      effect?.focused !== true || effect.target_visible_ordinary !== true || effect.front_in_process_on_display !== false ||
      observed?.frontmost_pid !== target.pid || observed.focused_window_id !== target.window_id) throw failure(raised)
    return `窗口 ${target.window_id} 已获得键盘焦点。上层另有窗口，坐标点击将核对实际接收窗口。`
  }
  async function listApps() {
    return (await apps()).sort((a, b) => Number(b.running) - Number(a.running)).slice(0, 400)
      .map(a => ({ app: id(a), name: clean(a.name), running: a.running, ...(a.running && { pid: a.pid }), ...(a.active && { active: true }) }))
  }
  const visibility = (w: Window) => w.is_on_screen ? 2 : w.on_current_space ? 1 : 0
  async function windows(pid: number) {
    const result = await call('list_windows', { pid, on_screen_only: false })
    if (result.failed || !Array.isArray(result.data.windows)) throw failure(result)
    return (result.data.windows as Window[]).filter(w => w?.pid === pid && positive(w.window_id) &&
      validRect(w.bounds)).sort((a, b) => visibility(b) - visibility(a) ||
      (b.z_index ?? -1) - (a.z_index ?? -1))
  }
  async function select(app: string, { app: name, pid, window_id: windowId, action }: Input, userText?: string) {
    const desktop = name === 'desktop'
    const canLaunch = platform === 'darwin' && !!name && !desktop && !pid && !windowId
    let deadline = Date.now() + (action === 'focus_app' ? 2000 : 0)
    let launched = false
    for (;;) {
      const current = await processFor(app, pid)
      if (!current && !canLaunch) throw new Error('目标应用未运行或进程已改变。')
      const list = current ? await windows(current.pid) : []
      const candidates = list.filter(w => {
        if (windowId) return w.window_id === windowId
        if (desktop) return platform === 'darwin' ? (w.layer ?? 0) < 0 : /^(program manager|workerw|progman|desktop|桌面)$/i.test(w.title)
        return !w.layer
      })
      // A localized title (飞书) may differ from the process name (Lark).
      // Use a unique named window or app title only within the authorized PID.
      const visible = candidates.filter(w => w.is_on_screen)
      let preferred: Window | undefined
      if (name && current && !desktop && !windowId && visible.length > 1) {
        const named = visible.filter(w => w.title?.length >= 2 && userText?.includes(w.title))
        const main = visible.filter(w => w.title && (matches(current, w.title) || w.title === w.app_name))
        if (named.length === 1) preferred = named[0]
        else if (main.length === 1) preferred = main[0]
      }
      const chosen = preferred ?? candidates[0]
      // Unknown z-order is not an ordering. Never let the enumeration order
      // decide which of two equally visible documents receives input.
      if (chosen && !preferred && !windowId && candidates.slice(1).some(w => visibility(w) === visibility(chosen) &&
        (w.z_index == null || chosen.z_index == null || w.z_index === chosen.z_index))) {
        throw new Error('无法确定最前面的窗口，请用 list_windows 核对并指定 window_id。')
      }
      if (chosen && current) {
        const choices = !windowId && visible.length > 1 ? visible.filter(w => w.title).slice(0, 10)
          .map(w => `${w.window_id}: ${literal(w.title)}`).join(', ') : ''
        return { target: { app, pid: current.pid, window_id: chosen.window_id }, choices }
      }
      // macOS apps may outlive their last window. Ask Launch Services to
      // open/reopen once, then wait for a real window on the authorized app.
      if (canLaunch && !launched) {
        const result = await call('launch_app', { bundle_id: app })
        if (result.failed || result.data.refusal || result.data.error || result.data.status === 'refused') throw failure(result)
        if (result.data.bundle_id && result.data.bundle_id !== app) throw new Error('启动回执与目标应用不匹配。')
        const launchedPid = result.data.pid
        if (typeof launchedPid === 'number' && positive(launchedPid)) pid = launchedPid
        launched = true
        deadline = Date.now() + 15_000
        continue
      }
      if (windowId || Date.now() >= deadline) {
        if (launched) throw new Error('已请求启动目标应用，但未等到可用窗口，请用 list_windows 确认。')
        throw new Error('目标窗口不可用，请用 list_windows 确认，不会切换到其他窗口。')
      }
      await delay(300, undefined, { signal })
    }
  }
  async function listWindows(app: string, pid?: number) {
    const current = await processFor(app, pid)
    if (!current && pid) throw new Error('目标进程已改变。')
    const list = current ? await windows(current.pid) : []
    return { running: !!current, windows: list.slice(0, 100).map(w => ({ pid: w.pid, window_id: w.window_id, title: clean(w.title || ''), on_screen: w.is_on_screen,
      bounds: w.bounds, layer: w.layer, z_index: w.z_index })) }
  }
  // An AX button exposed by the parent can belong to a separate native dialog.
  // Never re-use the parent's token or pixel frame on the receiving window.
  async function locateButton(target: Target, button: Button, source: Window, images: boolean) {
    const before = await verify(target)
    if (!before.is_on_screen) throw new Error('按钮所在窗口不可见，未发送点击。')
    const mode = images ? 'som' : 'ax'
    const result = await call('get_window_state', readWindow(target, mode, false, button.label))
    const state = snapshot(target, mode, result)
    const rows = result.data.elements as Element[]
    if (source.window_id !== target.window_id) {
      // Two stacked documents can have identical buttons in the same place.
      // Require a native dialog, or proof the original AX window was already
      // the receiver rather than the bound WindowServer parent.
      const root = rows[0]
      const dialog = root?.depth === 0 && (root.role === 'AXSheet' || root.role === 'AXDialog' ||
        (root.role === 'AXWindow' && (root.subrole === 'AXDialog' || root.subrole === 'AXSystemDialog')))
      const r = button.windowFrame
      const original = r && { x: r.x, y: r.y, width: r.w, height: r.h }
      const matchesOriginal = sameBounds(original, before.bounds) && !sameBounds(original, source.bounds)
      if (!dialog && !matchesOriginal) {
        throw new Error('无法确认接收窗口是原弹窗，未发送点击。请用 list_windows 核对窗口。')
      }
    }
    const matches = [...state.elements].filter(([, { button: b }]) => b && b.label === button.label && b.x === button.x && b.y === button.y)
    if (matches.length !== 1 || result.data.truncated || state.lines.length !== rows.length) {
      throw new Error('无法在接收窗口唯一定位原按钮，未发送点击。请用 list_windows 核对弹窗。')
    }
    const [element, { center }] = matches[0]
    const after = await verify(target)
    if (!after.is_on_screen || !sameBounds(before.bounds, after.bounds)) throw new Error('弹窗位置已变化，未发送点击。请重新 capture。')
    // Native sheets can report different AX and WindowServer bounds. Only
    // translate a center to pixels if both frames agree on the actual point.
    if (center && state.captureId && sameBounds(state.bounds, after.bounds)) {
      const [x, y] = clickPoint(state, after.bounds, center)
      if (Math.abs(x - button.x) <= 1 && Math.abs(y - button.y) <= 1) return { state, coordinate: center, x, y }
    }
    return { state, element, x: button.x, y: button.y }
  }
  return { resolve, verify, raise, listApps, listWindows, select, locateButton }
}

export function readWindow(target: Target, mode: Mode, preview = false, query?: string): DriverRequest['args'] {
  return { ...exact(target), include_accessibility_tree: mode !== 'vision', include_screenshot: mode !== 'ax',
    ...(mode !== 'vision' && { tree_format: 'elements', max_elements: query ? 1000 : 300, timeout_ms: 3000, ...(query && { query }) }),
    ...(mode !== 'ax' && { max_image_dimension: preview ? 1024 : 1600 }), ...(preview && { display_only: true }) }
}

function validRect(r?: Rect): r is Rect {
  return !!r && [r.x, r.y, r.width, r.height].every(Number.isFinite) && r.width > 0 && r.height > 0
}

function sameBounds(a: Rect | undefined, b: Rect) {
  return a && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height
}

// Convert bound screenshot pixels to Quartz points for AppKit hit-testing only.
// Cua still receives the original pixels and the single-use capture ID.
export function clickPoint(frame: Snapshot, b: Rect, [px, py]: number[]) {
  if (!frame.captureId || !sameBounds(frame.bounds, b)) {
    throw new Error('置前后窗口位置或大小不确定，未发送点击，请重新 capture。')
  }
  return [b.x + px * b.width / frame.width, b.y + py * b.height / frame.height]
}

export function pixels(reply: DriverReply) {
  if (reply.failed) throw failure(reply)
  const { data: d, image } = reply
  const bytes = image && Buffer.from(image, 'base64')
  if (!bytes || bytes.length < 24 || bytes.toString('hex', 0, 8) !== '89504e470d0a1a0a' || d.screenshot_frame_valid === false) {
    throw new Error(`没有有效的窗口截图（${d.degraded_reason ?? '请检查屏幕录制权限'}），可用 ax 查看控件。`)
  }
  const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20)
  if (width < 8 || height < 8 || width > 2048 || height > 2048 || (d.screenshot_width !== undefined && width !== d.screenshot_width) || (d.screenshot_height !== undefined && height !== d.screenshot_height)) throw new Error('截图尺寸无效。')
  return { bytes, width, height }
}

export function snapshot(target: Target, mode: Mode, reply: DriverReply): Snapshot {
  const { data: d } = reply
  if (reply.failed || d.degraded_reason === 'screen_locked') throw failure(reply)
  if (d.pid !== target.pid || d.window_id !== target.window_id) throw new Error('回执与目标窗口不匹配。')
  const image = mode === 'ax' ? undefined : reply.image
  const axOnly = mode === 'ax' || (mode === 'som' && !image)
  const { bytes, width, height } = axOnly ? { width: 0, height: 0, bytes: undefined } : pixels(reply)
  const bounds = validRect(d.window_bounds as Rect) ? d.window_bounds as Rect : undefined
  const elements: Snapshot['elements'] = new Map(), lines: string[] = []
  const rows = mode === 'vision' ? [] : d.elements
  if (!Array.isArray(rows)) throw new Error('未收到无障碍树。')
  const notes: string[] = []
  if (d.degraded_reason) notes.push(String(d.degraded_reason))
  let size = 0, webDepth = Infinity
  let windowFrame: Frame | undefined
  for (const e of rows as Element[]) {
    if (!e?.role || typeof e.role !== 'string') continue
    if (e.depth === 0) windowFrame = e.role === 'AXWindow' ? e.frame : undefined
    const index = e.element_index, token = e.element_token
    const fields = [clean(e.role), e.label && literal(e.label), e.value !== undefined && e.value !== e.label && `value=${literal(e.value)}`,
      e.enabled === false && 'disabled', e.selected && 'selected', e.actions?.length && `[${e.actions.slice(0, 10).map(clean).join(',')}]`]
    // Use the driver's delivered pixel rectangle, not the OS window bounds:
    // e.g. the Windows DWM bitmap origin excludes invisible resize borders.
    // Web content can expose unscaled text bounds at non-default zoom.
    // Retain the AX tokens, but don't paint static labels as click targets.
    if (e.depth <= webDepth) webDepth = e.role === 'AXWebArea' ? e.depth : Infinity
    const webLabel = webDepth !== Infinity && (e.role === 'AXWebArea' || e.role === 'AXStaticText' && !e.actions?.includes('AXPress'))
    const f = webLabel ? undefined : e.screenshot_frame
    let center: number[] | undefined
    if (f && f.w > 0 && f.h > 0 && width) {
      const x = Math.floor(f.x + f.w / 2)
      const y = Math.floor(f.y + f.h / 2)
      if (x >= 0 && x < width && y >= 0 && y < height) { center = [x, y]; fields.push(`@${x},${y}`) }
    }
    const line = ' '.repeat(Math.max(0, Math.min(e.depth || 0, 25))) + (index === undefined ? '' : `[${index}] `) + fields.filter(Boolean).join(' ')
    size += line.length
    if (size > 24000 || lines.length >= 300) { notes.push('元素列表已截断，可用 query 缩小范围'); break }
    if (index !== undefined) {
      if (!Number.isSafeInteger(index) || index < 0 || elements.has(index) || !token || token !== `${d.snapshot_id}:${index}` || !/^s[0-9a-f]{8}:\d+$/.test(token)) throw new Error('无效或重复的元素凭据。')
      // AX frames are in global Quartz points even on tree-only reads. Web
      // controls can have stale zoom-dependent frames, so never retarget them.
      const r = e.frame
      const button = webDepth === Infinity && e.role === 'AXButton' && e.enabled !== false && e.actions?.includes('AXPress') &&
        e.label && e.label.length <= 200 && r && [r.x, r.y, r.w, r.h].every(Number.isFinite) && r.w > 0 && r.h > 0
        ? { label: e.label, x: r.x + r.w / 2, y: r.y + r.h / 2, windowFrame } : undefined
      elements.set(index, { token, center, button })
    }
    lines.push(line)
  }
  if (!lines.length && d.filtered_element_count === 0 && Number(d.total_element_count) > 0) {
    notes.push('当前窗口没有匹配 query 的控件。可调整查询、用 vision 查看或用 list_windows 核对弹窗。')
  } else if (axOnly && !lines.length) throw new Error('未获取到无障碍元素，请检查辅助功能权限或调整查询。')
  if (axOnly && mode === 'som') notes.push('未获取到窗口截图，仅返回无障碍树。')
  if (d.truncated) notes.push(`无障碍树不完整：${d.truncation_reason ?? '已截断'}`)
  return { target, image, elements, lines, width, height, bounds, note: notes.join(' · '),
    hash: bytes ? createHash('sha256').update(bytes).digest('hex') : undefined,
    captureId: bytes && typeof d.capture_id === 'string' ? d.capture_id : undefined }
}
