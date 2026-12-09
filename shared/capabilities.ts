export const capabilities = {
  browser_use: ['操作浏览器', 'Use the browser'],
  computer_use: ['操作本机应用', 'Control desktop apps'],
  spawn_agent: ['委派与继续任务', 'Delegate and follow up on tasks'],
  send_message: ['向 Agent 发消息', 'Message an agent'],
  query_agents: ['查询项目 Agent', 'Look up project agents'],
  read_skill: ['读取 Skill', 'Read skills'],
  memory: ['管理长期记忆', 'Manage long-term memory'],
  create_workflow: ['创建工作流', 'Create workflows'],
  alpha_control: ['管理设置与工作区', 'Manage settings and workspaces'],
} as const

export interface CapabilitySettings { disabled: string[] }
