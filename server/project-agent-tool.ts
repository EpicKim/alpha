import { Type } from '@mariozechner/pi-ai'
import type { PromptTool } from './tool-prompt'
import type { Store } from './store'
import { queryProjectAgents } from './project-agent-query'

const parameters = Type.Object({
  id: Type.Optional(Type.String({ minLength: 1, maxLength: 128, description: '列表返回的项目 Agent ID，不接受 subagent ID。省略时列出全部项目 Agent。' })),
  git: Type.Optional(Type.Boolean({ description: '查询指定项目时，是否包含 Git 改动摘要。' })),
})

// Agents can use the CLI's read operations even in sandboxes without local network access.
export function projectAgentTool(store: Store): PromptTool {
  return {
    name: 'query_agents', label: '查询 Agent 状态', parameters,
    description: '只读查询本机 Alpha 的项目 Agent，包括当前项目。无参数调用会列出各项目 Agent 的名字、工作区路径和状态，传入项目 Agent ID 可查看最近结果，同时传入 git: true 可附带工作区改动摘要。列表只包含有工作区的项目 Agent。',
    async execute(_callId, args, signal) {
      const { id, git } = args as { id?: string; git?: boolean }
      signal?.throwIfAborted()
      if (git && !id) throw new Error('请先从列表中选择项目 Agent。')
      const data = await queryProjectAgents(store, id, !!git)
      return { content: [{ type: 'text', text: JSON.stringify(data) }], details: { resultSummary: id ? '已查询 Agent 详情' : '已查询 Agent 列表' } }
    },
  }
}
