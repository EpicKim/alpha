import type { ChatAttachment } from './chat-attachments'
import type { AgentProgress, SubagentOwner, Workflow } from './types'
import type { ManagerChoice } from './manager-models'

export interface ManagerToolCall {
  id: string
  at: string
  name: string
  state: import('./tool-call').ToolState
  durationMs?: number
  argumentsPreview?: string
  resultSummary?: string
  resultPreview: string
}

export interface ManagerMessage extends AgentProgress, SubagentOwner {
  id: string
  role: 'user' | 'assistant'
  toolCalls?: ManagerToolCall[]
  contextWindow?: import('./context-window').ReplyContext
  kind?: 'question'
  attachments?: ChatAttachment[]
  text: string
  createdAt: string
  deliveredAt?: string
  workspacePath?: string
  gitRepository?: string
  workflowId?: string
  minimalMode?: boolean
  modelChoice?: ManagerChoice
  forwardedChatId?: string
  createdWorkspace?: { requestHash: string; name: string; chatId: string; workspacePath: string; taskStarted: boolean }
  editedFrom?: string
  workflowSave?: 'pending' | 'saved' | 'dismissed'
  workflowResult?: string
  workflowStatus?: import('./types').Run['status']
  workflowFinishedAt?: string
  workflowDraft?: Workflow
  runId?: string
}

export function latestMessagePreview(messages: ManagerMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if ('fileAccess' in message) continue
    const text = message.text.trim() || message.liveText?.trim() || message.attachments?.map(item => item.name).join('、')
    if (text) return Array.from(text.replace(/\s+/g, ' ')).slice(0, 120).join('')
  }
  return ''
}

export interface ChatCleanupSettings {
  retentionDays: number
}

export interface ManagerSummary {
  workflowRunning: boolean
  unreadReplyId?: string
  preview: string
  id: string
  title: string
  updatedAt: string
  status: 'ready' | 'pending' | 'paused' | 'error'
  workspacePath?: string
  projectOrigin?: { chatId: string; messageId: string }
}

export interface ConversationMemory {
  throughId: string
  text: string
}

export interface ManagerChat extends Omit<ManagerSummary, 'preview' | 'unreadReplyId' | 'workflowRunning'> {
  latestReplyId?: string
  modelChoice?: ManagerChoice
  memory?: ConversationMemory
  reviewRequestId?: string
  activeRequestId?: string
  activeAssistantId?: string
  tokensPerSecond?: number // Live snapshot only; not stored in the transcript.
  messages: ManagerMessage[]
  error?: string
  paused?: { manager: boolean; choice?: ManagerChoice; runIds: string[]; alreadyPaused?: string[] }
}

// Background helpers use the same task space as their manager.
export function activePreviewCall(chat: ManagerChat) {
  if (chat.status !== 'pending' || !chat.activeAssistantId) return
  let latest: import('./types').AgentActivity | undefined
  for (const message of chat.messages) {
    const sources: AgentProgress[] = (message.subagents ?? []).filter(agent => agent.status === 'running')
    if (message.id === chat.activeAssistantId) sources.unshift(message)
    for (const source of sources) {
      const entry = source.activities?.findLast(item => item.tool)
      const tool = entry?.tool
      if (!entry || !tool || (tool.state !== 'running' && tool.state !== 'succeeded')) continue
      if (tool.name !== 'browser_use' && !(tool.name === 'computer_use' && tool.target !== 'apps')) continue
      if (!latest || entry.at >= latest.at) latest = entry
    }
  }
  return latest?.tool
}

export function browserCallPage(target?: string) {
  return target && /^p[1-9]\d*$/.test(target) ? target : 'p1'
}
