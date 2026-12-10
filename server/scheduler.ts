import { createHash, randomUUID } from 'node:crypto'
import { nextOccurrence, type ScheduledTask, type ScheduleView, type Timing } from '../shared/schedule'
import type { ManagerChoice } from '../shared/manager-models'
import type { Store } from './store'
import type { Manager } from './manager'
import { resolveWorkspacePath } from './paths'
import { HttpError } from './http'
import { stringField } from './workflow'

function timing(value: unknown): Timing {
  const rule = value as Timing | undefined
  if (rule?.kind === 'interval' && Number.isInteger(rule.hours) && rule.hours >= 1 && rule.hours <= 8760
    && Number.isSafeInteger(rule.anchor) && rule.anchor > 0 && rule.anchor < 8e15) return { kind: rule.kind, hours: rule.hours, anchor: rule.anchor }
  if (rule?.kind === 'weekly' && typeof rule.time === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(rule.time)
    && Array.isArray(rule.days) && rule.days.length && rule.days.every(d => Number.isInteger(d) && d >= 0 && d <= 6))
    return { kind: rule.kind, time: rule.time, days: [...new Set(rule.days)].sort() }
  throw new HttpError(400, '请选择有效的执行日期和时间。')
}
// Only edits invalidate an open editor. A run advances nextRun without changing the task definition.
export function scheduleView(task: ScheduledTask): ScheduleView {
  const { nextRun, ...definition } = task
  const revision = createHash('sha256').update(JSON.stringify(definition)).digest('hex')
  return { ...definition, nextRun, revision }
}
export function checkScheduleRevision(store: Store, id: string, revision: unknown) {
  const task = store.schedule(id)
  if (!task) throw new HttpError(404, '任务已删除。')
  if (revision !== scheduleView(task).revision) throw new HttpError(409, '任务已更改，请重新打开。')
  return task
}
export function saveSchedule(store: Store, body: Record<string, unknown>, modelChoice: ManagerChoice, id?: string) {
  const rule = timing(body.timing)
  if (typeof body.enabled !== 'boolean') throw new HttpError(400, '任务启用状态无效。')
  const previous = id ? checkScheduleRevision(store, id, body.revision) : undefined
  // Keep an unclaimed occurrence when only the instructions, model or name changed.
  const sameTiming = previous?.enabled && JSON.stringify(timing(previous.timing)) === JSON.stringify(rule)
  const nextRun = body.enabled ? (sameTiming ? previous.nextRun : nextOccurrence(rule, Date.now())) : null
  const task: ScheduledTask = { id: id ?? randomUUID(), name: stringField(body.name, '任务名称', 100).trim(),
    prompt: stringField(body.prompt, '任务内容', 65536).trim(), workspacePath: resolveWorkspacePath(body.workspacePath) ?? '',
    modelChoice, timing: rule, enabled: body.enabled, nextRun }
  store.saveSchedule(task)
  return scheduleView(task)
}
export function pauseSchedule(store: Store, id: string, revision: unknown) {
  const task = checkScheduleRevision(store, id, revision)
  const paused = { ...task, enabled: false, nextRun: null }
  store.saveSchedule(paused)
  return scheduleView(paused)
}
export function deleteSchedule(store: Store, id: string, revision: unknown) {
  checkScheduleRevision(store, id, revision)
  store.deleteSchedule(id)
}
export function startScheduler(store: Store, manager: Manager) {
  const tick = () => {
    const now = Date.now()
    try {
      for (const id of store.dueScheduleIds(now)) {
        try { manager.startScheduled(id, now) }
        catch (error) { console.error('定时任务启动失败', id, error) }
      }
    } catch (error) { console.error('定时任务调度失败', error) }
  }
  const timer = setInterval(tick, 5_000)
  tick()
  return () => clearInterval(timer)
}
