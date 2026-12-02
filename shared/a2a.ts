import type { AgentId, RunStatus, WorkflowSubagentRun } from './types'

export interface A2ATextPart {
  kind: 'text'
  text: string
}

/** A workflow result carried in an A2A v0.3 DataPart. */
export interface A2AHandoffData {
  subagentId: string
  agent: AgentId | NonNullable<WorkflowSubagentRun['historicalAgent']>
  agentAlias: string
  status: RunStatus
  artifact: {
    artifactId: string
    name: string
    parts: A2ATextPart[]
  }
}

/** Structured handoff for one workflow subagent. */
export interface A2AMessage {
  kind: 'message'
  role: 'user'
  messageId: string
  contextId: string
  taskId?: string
  parts: (A2ATextPart | { kind: 'data'; data: A2AHandoffData })[]
  metadata?: {
    workflowId: string
    runId: string
    templateId?: string
    subagentId: string
    agent: AgentId
    agentAlias?: string
  }
}
