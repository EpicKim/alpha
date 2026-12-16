import { StringEnum, Type } from '@mariozechner/pi-ai'

const buttons = ['left', 'right', 'middle', 'x1', 'x2'] as const
const maxHoldMs = 3000
export const pointerParameters = {
  button: Type.Optional(StringEnum(buttons, { description: 'Click or drag button. Default left. x1 and x2 are side buttons.' })),
  count: Type.Optional(Type.Integer({ minimum: 1, maximum: 3, description: 'Click count. Default 1.' })),
  holdMs: Type.Optional(Type.Integer({ minimum: 1, maximum: maxHoldMs, description: 'Hold a key or single click, then release. Omit for a tap.' })),
}

type Options = { action: string; button?: typeof buttons[number]; count?: number; holdMs?: number; modifier?: string }

// Validate before consuming the observation. Never silently turn an unsupported
// gesture into a plain left click.
export function validateGesture({ action, button, count, holdMs, modifier }: Options, modifiers: readonly string[]) {
  if (button !== undefined && (!['click', 'drag'].includes(action) || !buttons.includes(button))) throw new Error('无效的鼠标按钮或操作。')
  if (count !== undefined && (action !== 'click' || !Number.isInteger(count) || count < 1 || count > 3)) throw new Error('点击次数只能为 1、2 或 3。')
  if (holdMs !== undefined && (!(action === 'key' || (action === 'click' && (count ?? 1) === 1)) || !Number.isInteger(holdMs) || holdMs < 1 || holdMs > maxHoldMs)) {
    throw new Error(`holdMs 仅支持按键或单击，须为 1 到 ${maxHoldMs} 之间的整数。`)
  }
  if (modifier !== undefined && (!['click', 'drag', 'scroll'].includes(action) || !modifiers.includes(modifier))) throw new Error('无效的鼠标修饰键或操作。')
}

// Both native key maps use ANSI key positions. Literal text goes through type.
const shifted = new Map(Object.entries({
  '~': '`', '!': '1', '@': '2', '#': '3', '$': '4', '%': '5', '^': '6', '&': '7', '*': '8', '(': '9', ')': '0',
  '_': '-', plus: '=', '{': '[', '}': ']', '|': '\\', ':': ';', '"': "'", '<': ',', '>': '.', '?': '/',
}))
export function expandShiftedKey(value: string) {
  const parts = value.trim().replace(/(^|\+)\+$/, '$1plus').split('+').map(token => token.trim())
  const base = shifted.get(parts.at(-1)!.toLowerCase())
  if (!base) return value
  parts.pop()
  if (!parts.some(token => token.toLowerCase() === 'shift')) parts.push('shift')
  return [...parts, base].join('+')
}
