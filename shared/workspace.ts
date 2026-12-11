import { scheduleScope } from './schedule'

// New paths come from /workspaces/browse (realpath). Compare old Windows spellings
// without consulting the filesystem: a disconnected drive must remain in history.
export function workspaceKey(path = ''): string {
  const windows = /^(?:[a-z]:[\\/]|[\\/]{2})/i.test(path)
  const normalized = windows ? path.replaceAll('\\', '/').toLowerCase() : path
  return normalized.replace(/\/+$/, '') || (path ? '/' : '')
}

export function workspaceAgentName(path = ''): string {
  if (path === scheduleScope) return '定时任务'
  return path.split(/[\\/]/).filter(Boolean).pop() || path || '小A'
}

export interface WorkspaceDirectory {
  path: string
  parent: string | null
  folders: { name: string; path: string }[]
}

export interface WorkspaceEntry {
  name: string
  kind: 'folder' | 'file' | 'link'
}

export type WorkspaceEntryMutation =
  | { action: 'createFile' | 'createFolder'; path: string }
  | { action: 'move'; path: string; target: string }
  | { action: 'delete'; path: string }
