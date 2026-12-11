export const capabilities = {
  browser_use: ['操作浏览器', 'Use the browser'],
  computer_use: ['操作本机应用', 'Control desktop apps'],
  generate_image: ['生成图片', 'Generate images'],
  memory: ['管理长期记忆', 'Manage long-term memory'],
  query_agents: ['查询项目 Agent', 'Look up project agents'],
  read_skill: ['读取 Skill', 'Read skills'],
  send_message: ['向 Agent 发消息', 'Message an agent'],
  spawn: ['委派 subagent', 'Delegate to subagents'],
  alpha_control: ['管理设置与工作区', 'Manage settings and workspaces'],
} as const

export interface CapabilitySettings {
  disabled: string[]
  descriptions: Record<string, string>
}
