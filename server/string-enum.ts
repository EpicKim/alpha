import { Type } from 'typebox'

export function StringEnum<const T extends readonly string[]>(values: T, options?: { description?: string }) {
  return Type.Unsafe<T[number]>({ type: 'string', enum: [...values], ...options })
}
