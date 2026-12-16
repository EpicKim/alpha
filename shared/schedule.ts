import type { ManagerChoice } from './manager-models'

export const scheduleScope = 'builtin:schedules'
export const scheduleChatPrefix = 'scheduled-'
export function chatScope(chat: { id: string; workspacePath?: string }) {
  return chat.id.startsWith(scheduleChatPrefix) ? scheduleScope : chat.workspacePath ?? ''
}
export type Timing = { kind: 'interval'; hours: number; anchor: number } | { kind: 'weekly'; days: number[]; time: string }
export const scriptTypes = [
  { extension: '.ts', label: 'TypeScript', command: 'node' },
  { extension: '.sh', label: 'Shell', command: 'bash' },
  { extension: '.py', label: 'Python', command: 'python3' },
  { extension: '.mjs', label: 'JavaScript', command: 'node' },
] as const
export function scriptType(name: string) {
  return scriptTypes.find(type => name.endsWith(type.extension))
}
export function changeScriptType(filename: string, type: typeof scriptTypes[number]) {
  const name = filename.trim()
  const current = scriptType(name)
  const stem = current ? name.slice(0, -current.extension.length) : name.replace(/\.$/, '')
  return stem ? stem + type.extension : ''
}
const reserved = /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i
export function validScriptName(name: unknown): name is string {
  return typeof name === 'string' && /^[\p{L}\p{N}_-][\p{L}\p{N}_.-]{0,99}$/u.test(name)
    && !name.endsWith('.') && !reserved.test(name) && new TextEncoder().encode(name).length <= 240
}
export type ScheduleScript = { name: string; content: string }
export const scriptReference = (name: string) => `{{script:${name}}}`
export interface ScheduledTask {
  scripts?: ScheduleScript[]
  id: string
  name: string
  prompt: string
  workspacePath: string
  modelChoice: ManagerChoice
  timing: Timing
  enabled: boolean
  nextRun: number | null
}

export type ScheduleView = ScheduledTask & { revision: string }
export type ScheduleSummary = Omit<ScheduleView, 'scripts'> & { scriptCount: number }

// Advance from the scheduled anchor after sleep, coalescing missed slots.
export function nextOccurrence(rule: Timing, after: number): number {
  if (rule.kind === 'interval') {
    const step = rule.hours * 3_600_000
    return rule.anchor + Math.max(0, Math.floor((after - rule.anchor) / step) + 1) * step
  }
  const [hour, minute] = rule.time.split(':').map(Number)
  for (let offset = 0; offset <= 7; offset++) {
    const date = new Date(after)
    date.setDate(date.getDate() + offset)
    date.setHours(hour, minute, 0, 0)
    if (rule.days.includes(date.getDay()) && date.getTime() > after) return date.getTime()
  }
  throw new Error('无有效执行日期。')
}
