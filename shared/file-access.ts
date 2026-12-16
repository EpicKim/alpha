export type FileOperation = 'read_file' | 'write_file' | 'edit_file'
export type PermissionMode = 'ask' | 'yolo'
export interface ManagerPermissions {
  mode: PermissionMode
  windowsHostTerminal?: boolean
  sandboxUnavailable?: string
  terminalNetwork?: string
}
export type FileDecision = 'once' | 'session' | 'always' | 'deny'
export type FileQuestion = {
  id: string
  requestId: string
  target: string
} & ({
  operation: FileOperation | 'run_terminal'
  directory?: string
  background?: boolean
  windowsHostTerminal?: boolean
  sandboxPermissions?: 'danger-full-access'
  justification?: string
  command?: string
  provider?: never
  desktopScope?: never
} | {
  operation: 'desktop_access'
  provider: string
  desktopScope?: 'transient' | 'persistent' | 'screen'
  directory?: never
  background?: never
  windowsHostTerminal?: never
  sandboxPermissions?: never
  justification?: never
  command?: never
})
export const fileLabels = { read_file: '读取文件', write_file: '写入文件', edit_file: '编辑文件', run_terminal: '执行终端命令', desktop_access: '操作桌面应用' }

export interface AccessGrant {
  id: string
  chat: string
  directory: string
  operation: 'read_file' | 'write_file' | 'run_terminal' | 'desktop_access'
  app?: string
  command?: string
  background?: boolean
  sandboxPermissions?: 'danger-full-access'
}

export type ComputerUseSettingsTarget = 'accessibility' | 'screenRecording'
export interface ComputerUsePermissions {
  supported: boolean
  accessibility: boolean
  screenRecording: boolean
  postEvents: boolean
  granted: boolean
  error?: string
}

// System authentication UI must stay under the user's control. Applications
// that can execute commands or expose credentials need fresh consent each turn.
const systemAuthentication = new Set(['com.apple.securityagent', 'com.apple.loginwindow', 'com.apple.authorizationhost', 'com.apple.coreauthui'])
const sensitiveDesktopApps = new Set([
  'com.apple.terminal', 'com.googlecode.iterm2', 'com.mitchellh.ghostty', 'com.apple.scripteditor2',
  'com.apple.systempreferences', 'com.apple.keychainaccess', 'com.apple.passwords', 'com.1password.1password',
  'cmd', 'powershell', 'pwsh', 'windowsterminal', 'regedit',
])
export function desktopAccessLevel(app: string) {
  const id = app.toLowerCase().replace(/\.exe$/, '')
  if (systemAuthentication.has(id)) return 'blocked'
  return sensitiveDesktopApps.has(id) ? 'once' : 'standard'
}
