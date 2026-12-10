import { chatScope, scheduleScope } from '../shared/schedule'
import type { ManagerSummary } from '../shared/manager'

import { workspaceKey } from '../shared/workspace'
export { workspaceKey } from '../shared/workspace'

import type { WorkspaceHistory } from '../shared/workspace-history'
export { decodeHistory, type WorkspaceHistory } from '../shared/workspace-history'

// The order is shared across tabs, while each tab keeps its current workspace.
export function withWorkspacePaths(state: WorkspaceHistory, paths: string[]): WorkspaceHistory {
  const key = workspaceKey(state.current)
  return { ...state, current: key === scheduleScope ? key : paths.find(path => workspaceKey(path) === key) ?? '', paths }
}
export function selectWorkspace(state: WorkspaceHistory, path: string): WorkspaceHistory {
  const key = workspaceKey(path)
  if (path === scheduleScope) return { ...state, current: path }
  const existing = state.paths.find(item => workspaceKey(item) === key)
  return { ...state, current: existing ?? path, paths: path && !existing ? [...state.paths, path] : state.paths,
    ...(state.trashedPaths && { trashedPaths: state.trashedPaths.filter(item => workspaceKey(item) !== key) }) }
}
export function moveWorkspace(state: WorkspaceHistory, source: string, target: string): WorkspaceHistory {
  const from = state.paths.indexOf(source), to = state.paths.indexOf(target)
  if (from < 0 || to < 0 || from === to) return state
  const paths = [...state.paths]
  paths.splice(from, 1)
  paths.splice(to, 0, source)
  return { ...state, paths }
}
export function removeWorkspace(state: WorkspaceHistory, path: string): WorkspaceHistory {
  const key = workspaceKey(path)
  const existing = state.paths.find(item => workspaceKey(item) === key)
  if (!path || !existing) return state
  return { ...state, current: workspaceKey(state.current) === key ? '' : state.current,
    paths: state.paths.filter(item => workspaceKey(item) !== key),
    trashedPaths: [existing, ...(state.trashedPaths ?? []).filter(item => workspaceKey(item) !== key)] }
}
export function restoreWorkspace(state: WorkspaceHistory, path: string): WorkspaceHistory {
  const key = workspaceKey(path)
  const existing = state.trashedPaths?.find(item => workspaceKey(item) === key)
  if (!existing) return state
  return { ...state, paths: state.paths.some(item => workspaceKey(item) === key) ? state.paths : [...state.paths, existing],
    trashedPaths: state.trashedPaths!.filter(item => workspaceKey(item) !== key) }
}
export function deleteTrashedWorkspace(state: WorkspaceHistory, path: string): WorkspaceHistory {
  const key = workspaceKey(path)
  return { ...state, trashedPaths: (state.trashedPaths ?? []).filter(item => workspaceKey(item) !== key) }
}
export function emptyWorkspaceTrash(state: WorkspaceHistory): WorkspaceHistory {
  return { ...state, trashedPaths: [] }
}
export function workspaceChats(items: ManagerSummary[], path: string) {
  const key = workspaceKey(path)
  return items.filter(item => workspaceKey(chatScope(item)) === key)
}
