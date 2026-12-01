export interface McpSubagentTarget {
  workflowId: string
  subagentId: string
}

export interface McpConfig {
  id: string
  revision: string
  name: string
  manager: boolean
  subagents: McpSubagentTarget[]
  connection: { type: 'http'; url: string; bearerEnv: string } | { type: 'stdio'; command: string; args: string[]; env: string[] }
}

export interface McpToolInfo {
  name: string
  description?: string
}
