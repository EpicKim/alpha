import { Type } from '@mariozechner/pi-ai'
import type { PromptTool } from './tool-prompt'
import type { Store } from './store'
import { queryProjectAgents } from './project-agent-query'

const parameters = Type.Object({
  id: Type.Optional(Type.String({ minLength: 1, maxLength: 128, description: '列表返回的项目 Agent ID，不接受 subagent ID。省略时列出全部项目 Agent。' })),
  chatId: Type.Optional(Type.String({ minLength: 1, maxLength: 128, description: 'Agent 详情返回的会话 ID。与 id 一起使用，查看该会话最近用户请求的主 Agent 工具调用。' })),
  offset: Type.Optional(Type.Integer({ minimum: 0, description: '工具调用的分页起点，默认 0。' })),
  git: Type.Optional(Type.Boolean({ description: '查询指定项目时，是否包含 Git 改动摘要。' })),
})

export const queryAgentsDescription = '只读查询本机 Alpha 的项目 Agent，包括当前项目。无参数调用会列出各项目 Agent 的名字、工作区路径和状态，传入项目 Agent ID 可查看最近结果，同时传入 git: true 可附带工作区改动摘要。详情中的 latestChatId 指向最近更新的会话，latestResult.chatId 指向最近结果的会话。传入 id 和 chatId 可按顺序读取调用记录。'

// Agents can use the CLI's read operations even in sandboxes without local network access.
export function projectAgentTool(store: Store): PromptTool {
  return {
    name: 'query_agents', label: '查询 Agent 状态', parameters,
    description: queryAgentsDescription,
    async execute(_callId, args, signal) {
      const { id, git, chatId, offset } = args as { id?: string; git?: boolean; chatId?: string; offset?: number }
      signal?.throwIfAborted()
      if (offset !== undefined && (!chatId || !Number.isSafeInteger(offset) || offset < 0)) throw new Error('分页起点需要指定会话和非负整数。')
      if ((git || chatId) && !id) throw new Error('请先从列表中选择项目 Agent。')
      const data = await queryProjectAgents(store, id, !!git, chatId, offset)
      return { content: [{ type: 'text', text: JSON.stringify(data) }], details: { resultSummary: chatId ? '已查询会话工具调用' : id ? '已查询 Agent 详情' : '已查询 Agent 列表' } }
    },
  }
}
