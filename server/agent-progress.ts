import type { ManagerMessage, ManagerToolCall } from '../shared/manager'
import type { ToolCall } from '../shared/tool-call'
import type { AgentActivity, AgentProgress, SubagentOwner } from '../shared/types'
import { currentTool } from './tool-activity.js'

// Crash recovery has no live abort controller to settle in-flight helpers.
export function interruptSubagents(owner: SubagentOwner, reason: string) {
  for (const record of owner.subagents ?? []) {
    if (record.status !== 'running') continue
    Object.assign(record, { status: 'cancelled', finishedAt: new Date().toISOString(), error: reason })
  }
}

const maxActivities = 60
export const maxLiveText = 131072

export function appendText(progress: AgentProgress, delta: string) {
  const text = (progress.liveText ?? '') + delta
  if (text.length > maxLiveText) {
    progress.liveTextOffset = (progress.liveTextOffset ?? 0) + text.length - maxLiveText
  }
  progress.liveText = text.slice(-maxLiveText)
}

// Only browser snapshots materialize summaries. Checkpoints serialize the original activities.
const liveSummaries = new WeakMap<AgentActivity, string>()

export function clearSummaries(progress: AgentProgress) {
  for (const entry of progress.activities ?? []) liveSummaries.delete(entry)
}

export function liveProgress<T extends AgentProgress & SubagentOwner>(progress: T): T {
  if ('status' in progress && progress.status !== 'running') return progress
  const snapshot = { ...progress }
  if (progress.activities) snapshot.activities = progress.activities.map(entry => {
    const summary = liveSummaries.get(entry)
    return summary ? { ...entry, summary } : entry
  })
  if (progress.subagents) snapshot.subagents = progress.subagents.map(liveProgress)
  return snapshot
}

export function appendActivity(progress: AgentProgress, message: string, summary?: string) {
  const history = progress.activities ??= []
  const tool = summary ? undefined : currentTool.getStore()
  const entry = tool && history.find(item => item.tool?.id === tool.id)
  if (tool && entry) {
    if (entry.tool?.state !== 'running') return false
    if (tool.state === 'running' && (!tool.command || tool.command === entry.tool.command)) return false
    entry.tool = tool
    entry.message = message
  } else {
    const textOffset = (progress.liveTextOffset ?? 0) + (progress.liveText?.length ?? 0)
    const last = history.at(-1)
    if (!tool && !last?.tool && last?.message === message && last.textOffset === textOffset) {
      if (summary) {
        if (liveSummaries.get(last) === summary) return false
        liveSummaries.set(last, summary)
        return true
      }
      if (!liveSummaries.has(last)) return false
    }
    const activity = { at: new Date().toISOString(), message, textOffset, ...(tool && { tool }) }
    if (summary) liveSummaries.set(activity, summary)
    history.push(activity)
  }
  // Keep every live call until its terminal event, even during long bursts.
  while (history.length > maxActivities) {
    const removable = history.findIndex(item => item.tool?.state !== 'running')
    if (removable < 0) break
    history.splice(removable, 1)
  }
  return true
}

export function managerCallPreview(at: string, tool: ToolCall): ManagerToolCall {
  const result = tool.errorDetail ?? tool.resultText ?? ''
  return { id: tool.id, at, name: tool.name, state: tool.state, durationMs: tool.durationMs,
    argumentsPreview: (tool.command ?? tool.argumentPreview ?? tool.target)?.slice(0, 500),
    resultSummary: tool.resultSummary?.slice(0, 500),
    resultPreview: result.length <= 500 ? result : result.slice(0, 249) + '…' + result.slice(-250) }
}

export function appendManagerActivity(reply: ManagerMessage, label: string, summary?: string) {
  if (summary) return appendActivity(reply, label || '正在分析任务', summary)
  const tool = currentTool.getStore()
  if (!tool) return appendActivity(reply, label)
  // A terminal event can evict its own activity when many calls are in flight.
  const calls = reply.toolCalls ??= []
  const index = calls.findLastIndex(call => call.id === tool.id)
  if (index >= 0 && calls[index].state !== 'running') return false
  const at = index < 0 ? new Date().toISOString() : calls[index].at
  if (!appendActivity(reply, label)) return false
  const preview = managerCallPreview(at, tool)
  if (index < 0) calls.push(preview)
  else calls[index] = preview
  return true
}
