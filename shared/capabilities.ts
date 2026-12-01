export const capabilities = {
  browser_use: '操作浏览器',
  computer_use: '操作本机窗口',
  spawn: '委派助手',
  send_message: '向 Agent 发消息',
  query_agents: '查询项目 Agent 状态',
  read_skill: '读取 Skill',
  memory: '长期记忆',
  create_workflow: '创建工作流',
  alpha_control: '管理 Alpha 设置与工作区',
} as const

export type CapabilityRole = 'alpha' | 'subagent'
export type CapabilitySettings = Record<CapabilityRole, string[]>
export const capabilityRoles = ['alpha', 'subagent'] as const
export const supportsCapability = (role: CapabilityRole, id: string) =>
  Object.hasOwn(capabilities, id) && (!['create_workflow', 'alpha_control'].includes(id) || role === 'alpha')
