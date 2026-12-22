export const capabilities = {
  browser_use: ['操作浏览器', 'Use the browser'],
  computer_use: ['操作本机应用', 'Control desktop apps'],
  generate_image: ['生成图片', 'Generate images'],
  grep: ['搜索文件内容', 'Search file contents'],
  memory: ['管理长期记忆', 'Manage long-term memory'],
  read_skill: ['读取 Skill', 'Read skills'],
  send_message: ['向 Agent 发消息', 'Message an agent'],
  spawn: ['委派 subagent', 'Delegate to subagents'],
} as const

export interface CapabilitySettings {
  disabled: string[]
  descriptions: Record<string, string>
}
