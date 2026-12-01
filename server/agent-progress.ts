import type { AgentProgress, SubagentOwner } from '../shared/types'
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

export function appendActivity(progress: AgentProgress, message: string) {
  const history = progress.activities ??= []
  const tool = currentTool.getStore()
  const entry = tool && history.find(item => item.tool?.id === tool.id)
  if (tool && entry) {
    if (entry.tool?.state !== 'running' || tool.state === 'running') return false
    entry.tool = tool
    entry.message = message
  } else {
    const textOffset = (progress.liveTextOffset ?? 0) + (progress.liveText?.length ?? 0)
    const last = history.at(-1)
    if (!tool && !last?.tool && last?.message === message && last.textOffset === textOffset) return false
    history.push({ at: new Date().toISOString(), message, textOffset, ...(tool && { tool }) })
  }
  // Keep every live call until its terminal event, even during long bursts.
  while (history.length > maxActivities) {
    const removable = history.findIndex(item => item.tool?.state !== 'running')
    if (removable < 0) break
    history.splice(removable, 1)
  }
  return true
}
