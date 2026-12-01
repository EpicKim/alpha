import { api } from './workspace'

type Preferences = Record<string, string>
const endpoint = '/client-preferences'
const listeners = new Set<() => void>()
let snapshot: Preferences = {}
let tail = Promise.resolve()
const pending = new Map<string, { value: string | null }>()

export function getPreference(key: string) {
  const change = pending.get(key)
  return change ? change.value : snapshot[key] ?? null
}

export function subscribePreferences(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

function enqueue(request: () => Promise<Preferences>) {
  const result = tail.then(async () => {
    const next = await request()
    if (JSON.stringify(next) === JSON.stringify(snapshot)) return
    snapshot = next
    listeners.forEach(listener => listener())
  })
  tail = result.catch(() => {})
  return result
}

export function setPreference(key: string, value: string | null) {
  const change = { value }
  pending.set(key, change)
  listeners.forEach(listener => listener())
  return enqueue(() => api<Preferences>(endpoint, 'POST', { values: { [key]: value } })).finally(() => {
    if (pending.get(key) !== change) return
    pending.delete(key)
    listeners.forEach(listener => listener())
  })
}

export function refreshPreferences() {
  return enqueue(() => api<Preferences>(endpoint))
}

export { refreshPreferences as initializePreferences }
