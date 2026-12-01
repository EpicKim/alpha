import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import type { ToolCall, ToolState } from '../shared/tool-call.js'

// Existing planner, manager and workflow activity sinks accept plain labels.
// Carry structured call identity alongside the label until the sink persists it.
export const currentTool = new AsyncLocalStorage<ToolCall>()

export function toolReporter(report?: (message: string) => void, scope: string = randomUUID()) {
  return (id: string, name: string, state: ToolState, message: string, details?: Omit<ToolCall, 'id' | 'name' | 'state'>) => {
    if (report) currentTool.run({ id: scope + ':' + id, name, state, ...details }, report, message)
  }
}
