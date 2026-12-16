import { createHash } from 'node:crypto'
import { StringEnum, Type, type Static } from '@mariozechner/pi-ai'
import type { DriverReply, DriverRequest } from './desktop-native'
import { driverCode, exact, type Snapshot } from './desktop-window'

// Keep a literal plus distinguishable from the chord separator.
const shifted = new Map(Object.entries({
  '~': '`', '!': '1', '@': '2', '#': '3', '$': '4', '%': '5', '^': '6', '&': '7', '*': '8', '(': '9', ')': '0',
  '_': '-', plus: '=', '{': '[', '}': ']', '|': '\\', ':': ';', '"': "'", '<': ',', '>': '.', '?': '/',
}))
function expandShiftedKey(value: string) {
  const parts = value.trim().replace(/(^|\+)\+$/, '$1plus').split('+').map(token => token.trim())
  const base = shifted.get(parts.at(-1)!.toLowerCase())
  if (!base) return value
  parts.pop()
  if (!parts.some(token => token.toLowerCase() === 'shift')) parts.push('shift')
  return [...parts, base].join('+')
}

const element = Type.Optional(Type.Integer({ minimum: 0, description: 'Index from the last snapshot.' }))
const coordinate = Type.Optional(Type.Array(Type.Integer({ minimum: 0 }), { minItems: 2, maxItems: 2, description: '[x,y] in captured window pixels.' }))
const modifierKeys = ['cmd', 'ctrl', 'shift', 'option', 'alt', 'fn'] as const
export const parameters = Type.Object({
  action: StringEnum(['list_apps', 'list_windows', 'focus_app', 'capture', 'click', 'double_click', 'right_click', 'middle_click', 'drag', 'scroll', 'type', 'key', 'set_value', 'wait'] as const),
  mode: Type.Optional(StringEnum(['som', 'vision', 'ax'] as const, { description: 'Numbered PNG + tree (default), plain PNG, or text-only tree.' })),
  app: Type.Optional(Type.String({ maxLength: 255, description: 'App name or ID. On macOS, capture and focus_app open the named app in the background if needed. Omit to stay on target. capture(app="screen") is read-only; desktop targets the OS shell.' })),
  pid: Type.Optional(Type.Integer({ minimum: 1 })), window_id: Type.Optional(Type.Integer({ minimum: 1 })),
  query: Type.Optional(Type.String({ maxLength: 200, description: 'Capture only matching controls and ancestors; | means OR.' })),
  view: Type.Optional(Type.String({ description: 'Single-use view token from the latest observation, required for input.' })),
  element, coordinate, from_element: element, to_element: element, from_coordinate: coordinate, to_coordinate: coordinate,
  button: Type.Optional(StringEnum(['left', 'right', 'middle'] as const)),
  modifiers: Type.Optional(Type.Array(StringEnum(modifierKeys), { maxItems: 5, uniqueItems: true })),
  direction: Type.Optional(StringEnum(['up', 'down', 'left', 'right'] as const)),
  amount: Type.Optional(Type.Integer({ minimum: 1, maximum: 50, description: 'Scroll ticks; default 3.' })),
  text: Type.Optional(Type.String({ maxLength: 65536 })), value: Type.Optional(Type.String({ maxLength: 65536, description: 'set_value: field value, slider value or option label.' })),
  keys: Type.Optional(Type.String({ maxLength: 128, description: 'Key or chord, e.g. return, cmd+s, ctrl+shift+t.' })),
  seconds: Type.Optional(Type.Number({ minimum: 0, maximum: 30 })),
  raise_window: Type.Optional(Type.Boolean({ description: 'focus_app only. Persistent activation requires separate approval.' })),
  delivery_mode: Type.Optional(StringEnum(['background', 'foreground'] as const, { description: 'Default background. Temporary foreground requires separate approval.' })),
  bring_to_front: Type.Optional(Type.Boolean({ description: 'Persistent activation before foreground input; separate approval.' })),
  capture_after: Type.Optional(Type.Boolean({ description: 'Return a fresh observation after input (default true).' })),
}, { additionalProperties: false })
export type Input = Static<typeof parameters>

function chord(keys: string, platform: NodeJS.Platform) {
  const parts = expandShiftedKey(keys).toLowerCase().split('+').map(k => k.trim())
  const key = parts.pop()!
  const mods = parts.map(k => k === 'command' || k === 'super' ? 'cmd' : k === 'control' ? 'ctrl' : k === 'option' ? 'alt' : k)
  if (!/^(?:[a-z0-9]|[\[\];',./\\=`-]|f(?:[1-9]|1\d|2[0-4])|kp_(?:\d|plus|minus|multiply|divide|decimal|enter)|enter|return|escape|esc|space|backspace|delete|tab|left|up|right|down|home|end|pageup|pagedown|insert|forwarddelete)$/.test(key) ||
      mods.some(k => !modifierKeys.some(m => m === k)) || new Set(mods).size !== mods.length ||
      (mods.includes('cmd') && (platform !== 'darwin' || ['tab', 'space', '`'].includes(key))) ||
      (mods.includes('alt') && ['tab', 'escape', 'esc', 'delete', 'f4'].includes(key)) ||
      (mods.includes('ctrl') && ['escape', 'esc'].includes(key))) throw new Error('无效或跨应用的按键组合。')
  return [...mods, key]
}

export function inputRequest(input: Input, view: Snapshot, platform: NodeJS.Platform): DriverRequest {
  const { action, element, coordinate, button, modifiers } = input
  const args: DriverRequest['args'] = exact(view.target)
  const get = (index: number) => {
    const e = view.elements.get(index)
    if (!e) throw new Error('元素不在本次观察中。')
    return e
  }
  const point = (xy?: number[], index?: number) => {
    if (xy && index !== undefined) throw new Error('元素与坐标只能二选一。')
    const p = index === undefined ? xy : get(index).center
    if (!p || p.length !== 2 || !p.every(Number.isInteger) || p[0] < 0 || p[1] < 0 || p[0] >= view.width || p[1] >= view.height) throw new Error('请提供截图范围内的坐标。')
    return p
  }
  if (input.delivery_mode === 'foreground') args.delivery_mode = 'foreground'
  if (button && action !== 'click' && action !== 'drag') throw new Error('仅 click 和 drag 可指定 button。')
  if (modifiers?.length) {
    if (!['click', 'drag'].includes(action) || modifiers.some(m => !modifierKeys.includes(m))) throw new Error('不支持该操作的修饰键。')
    args.modifier = modifiers
  }
  if (action === 'drag') {
    if (element !== undefined || coordinate) throw new Error('drag 需要指定起点和终点。')
    const [from_x, from_y] = point(input.from_coordinate, input.from_element), [to_x, to_y] = point(input.to_coordinate, input.to_element)
    if (from_x === to_x && from_y === to_y) throw new Error('拖动起点和终点不能相同。')
    return { action, args: { ...args, from_x, from_y, to_x, to_y, ...(button && { button }) } }
  }
  if (element !== undefined && coordinate) throw new Error('元素与坐标只能二选一。')
  if (element !== undefined) args.element_token = get(element).token
  if (coordinate) [args.x, args.y] = point(coordinate)
  switch (action) {
    case 'click': case 'double_click': case 'middle_click': case 'right_click': {
      if (!coordinate && element === undefined) throw new Error('点击需要元素或坐标。')
      if (action === 'double_click') return { action, args }
      if (coordinate && view.captureId) args.capture_id = view.captureId
      args.button = action === 'middle_click' ? 'middle' : action === 'right_click' ? 'right' : button ?? 'left'
      return { action: 'click', args }
    }
    case 'scroll': {
      const amount = input.amount ?? 3
      if (!Number.isInteger(amount) || amount < 1 || amount > 50) throw new Error('滚动刻度无效。')
      return { action, args: { ...args, amount, direction: input.direction ?? 'down' } }
    }
    case 'key': {
      const keys = chord(input.keys ?? '', platform)
      return keys.length === 1 ? { action: 'press_key', args: { ...args, key: keys[0] } } : { action: 'hotkey', args: { ...args, keys } }
    }
    case 'type': case 'set_value': {
      const value = action === 'type' ? input.text : input.value
      if (value === undefined || value.includes('\0') || Buffer.byteLength(value) > 65536) throw new Error('请提供不含 NUL、最多 65536 字节的文字。')
      if (action === 'set_value') {
        if (element === undefined || args.delivery_mode) throw new Error('set_value 需要元素索引，仅使用无障碍接口。')
        return { action, args: { ...args, value } }
      }
      if (!value) throw new Error('请提供要输入的文字。')
      return { action: 'type_text', args: { ...args, text: value } }
    }
    default: throw new Error('不支持的窗口操作。')
  }
}

// Advice to retry in the foreground is specific to this input. A fresh
// capture rotates driver tokens, so compare the element's observed identity
// instead. Do not retain the typed text in the escalation record.
export function inputIdentity(request: DriverRequest, view: Snapshot, element?: number) {
  const { capture_id, delivery_mode, element_token, ...args } = request.args
  const control = element === undefined ? undefined : view.elements.get(element)?.identity
  return createHash('sha256').update(JSON.stringify([request.action, args, control])).digest('hex')
}

// A successful transport is not evidence that a control changed. Match the
// Hermes delivery ladder, with confirmation taking precedence over advice.
export function verdict(action: string, reply: DriverReply) {
  const { data: d, failed } = reply
  const code = driverCode(reply)
  const delivery = d.delivery as { mode?: string; delivered_count?: number } | undefined
  const escalation = d.escalation as { target?: string; reason?: string; recommended?: string } | undefined
  const error = d.error as { hint?: string } | undefined
  const typed = action === 'type_text'
  const delivered = typed ? delivery?.delivered_count ?? d.delivered_chars : undefined
  const refused = d.effect === 'refused' || d.status === 'refused'
  const evidence = { ok: !failed && !refused, effect: d.effect, route: d.route, delivery_mode: delivery?.mode, code,
    delivered_chars: delivered, requested_chars: d.requested_chars, message: reply.message ?? error?.hint }
  if (d.effect === 'confirmed') return { ...evidence, decision: 'done' as const }
  // Zero delivery on an incomplete write is distinct from a synthesis budget
  // refusal. The latter can require chunking, not replacing the whole field.
  if (typed && code === 'type_text_incomplete' && delivered === 0 && Number(d.requested_chars) > 0) {
    return { ...evidence, decision: 'escalate' as const, recommended: 'set_value' }
  }
  if (['partial', 'unknown', 'indeterminate', 'unverifiable'].includes(String(d.effect)) ||
      (typed && code === 'type_text_incomplete') || (!failed && !refused && !code && d.effect !== 'suspected_noop')) {
    return { ...evidence, decision: 'verify_fresh_state' as const }
  }
  // Successful ActionResult and diagnostic isError envelopes have different
  // escalation fields. Neither one is approval to perform another action.
  const recommended = failed ? escalation?.recommended : escalation?.target
  return { ...evidence, decision: 'escalate' as const, recommended, reason: escalation?.reason }
}
