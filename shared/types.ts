import type { ChatAttachment } from './chat-attachments'
import type { ToolCall } from './tool-call'

export const sourceIds = ['codex', 'claude', 'claude-desktop'] as const
export type LocalSourceId = (typeof sourceIds)[number]
export type CustomSourceId = `custom-${string}`
export type SourceId = LocalSourceId | CustomSourceId
export type CustomProviderProtocol = 'openai-completions' | 'openai-responses' | 'anthropic-messages'

export function isCustomSource(value: unknown): value is CustomSourceId {
  return typeof value === 'string' && /^custom-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(value)
}
export function isSource(value: unknown): value is SourceId {
  return isLocalSource(value) || isCustomSource(value)
}
export function isLocalSource(value: unknown): value is LocalSourceId {
  return sourceIds.some(id => id === value)
}
export type LocalAgentId = 'pi'
export type AgentId = LocalAgentId
export const standardReasoningEfforts = ['low', 'medium', 'high'] as const
export const reasoningEfforts = [...standardReasoningEfforts, 'xhigh', 'max'] as const
export type ReasoningEffort = (typeof reasoningEfforts)[number]
export interface AgentExecution {
  agent: AgentId
  source?: SourceId
  agentAlias?: string
  model?: string
  reasoningEffort?: ReasoningEffort
}
export const maxLoopIterations = 50
export interface SubagentLoop {
  maxIterations?: number
}
export type SubagentIcon = 'brief' | 'research' | 'outline' | 'write'
export interface WorkflowSubagent extends AgentExecution {
  id: string
  prompt: string
  icon?: SubagentIcon
  loop?: SubagentLoop
  position: { x: number; y: number }
}
export type Condition = 'success' | 'failure' | 'always' | 'contains'
export interface Edge {
  id: string
  source: string
  target: string
  condition: Condition
  value?: string
  label?: string
}
export interface Workflow {
  id: string
  name: string
  description: string
  workspacePath?: string
  subagents: WorkflowSubagent[]
  edges: Edge[]
  updatedAt: string
}
export type RunStatus = 'queued' | 'running' | 'waiting' | 'succeeded' | 'failed' | 'cancelled' | 'skipped' | 'paused'
export interface AgentQuestion {
  progressBeforeAnswer?: AgentProgress
  id: string
  question: string
  options?: string[]
  answer?: string
}
export interface AgentActivity {
  at: string
  message: string
  textOffset?: number
  tool?: ToolCall
}
export const transientPhases = new Set([
  '正在请求模型', '正在分析任务', '正在生成回复', '正在准备工具调用', 'Claude Code 已就绪',
])
export interface AgentProgress {
  contextWindow?: import('./context-window').ReplyContext
  activities?: AgentActivity[]
  liveText?: string
  liveTextOffset?: number
}
export interface SubagentRun extends AgentProgress {
  memberId?: string
  subagentId: string
  agentAddress?: string
  historyScope?: string
  parentToolCallId: string
  task: string
  status: 'running' | 'succeeded' | 'failed' | 'cancelled'
  startedAt: string
  finishedAt?: string
  output?: string
  error?: string
  executionId?: string
  attempt?: number
  iteration?: number
}
export interface SubagentOwner {
  subagents?: SubagentRun[]
}
export interface SubagentInstruction { subagentId: string; instruction: string }
export interface WorkflowSubagentRun extends AgentExecution, AgentProgress, SubagentOwner {
  templateId?: string
  workItemIndex?: number
  pendingInstructions?: { messageId: string; text: string }[]
  instructions?: string[]
  attempt?: number
  historicalAgent?: 'codex' | 'claude' | 'a2a'
  subagentId: string
  startOrder?: number
  status: RunStatus
  loop?: SubagentLoop
  iteration?: number
  questions?: AgentQuestion[]
  output?: string
  error?: string
}
export interface Run {
  orderedWorkItems?: string[]
  report?: string
  fileAccess?: import('./file-access').FileQuestion
  attachments?: ChatAttachment[]
  id: string
  contextId?: string
  directory?: string
  workflowId: string
  workflowName: string
  startedAt: string
  finishedAt?: string
  status: RunStatus
  input: string
  subagents: WorkflowSubagentRun[]
}
export interface ImageRoute { source: CustomSourceId | 'codex' | 'codex-image'; model: string }
export type ImageInputOverrides = Record<string, 'yes' | 'no'>

export interface Discovery {
  startupImport?: { id: string; sources: LocalSourceId[] }
  providerReminder?: string
  imageOff?: boolean
  imageRoute?: ImageRoute
  skills?: { id: string; description: string }[]
  agents: {
    id: LocalAgentId
    name: string
    available: boolean
    detail: string
    defaultModel?: string
    defaultReasoningEffort?: string
    importedModels?: { id: string; efforts: ReasoningEffort[] }[]
  }[]
  configs?: { imageInputOverrides?: ImageInputOverrides; availableModels?: string[]; enabledModels?: string[]; source: SourceId; name: string; host?: string; baseUrl?: string; protocol?: CustomProviderProtocol; defaultModel: string; defaultReasoningEffort: string;
    importedModels: { id: string; efforts: ReasoningEffort[] }[]; provider: 'openai' | 'openai-codex' | 'anthropic' }[]
  sources: { id: LocalSourceId; name: string; available: boolean; detail: string }[]
  selectedSource: SourceId | null
}
