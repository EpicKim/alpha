import { scheduleScope } from './schedule'
import { workspaceKey } from './workspace'

export interface WorkspaceHistory { current: string; paths: string[]; trashedPaths?: string[] }

export function decodeHistory(state: WorkspaceHistory): WorkspaceHistory {
  const seen = new Set<string>()
  const paths: string[] = []
  for (const path of Array.isArray(state?.paths) ? state.paths : []) {
    if (typeof path !== 'string' || !path || path === scheduleScope || seen.has(workspaceKey(path))) continue
    seen.add(workspaceKey(path)); paths.push(path)
  }
  const trashedPaths: string[] = []
  for (const path of Array.isArray(state?.trashedPaths) ? state.trashedPaths : []) {
    if (typeof path !== 'string' || !path || path === scheduleScope || seen.has(workspaceKey(path))) continue
    seen.add(workspaceKey(path)); trashedPaths.push(path)
  }
  const current = typeof state?.current === 'string' ? workspaceKey(state.current) : ''
  return { current: current === scheduleScope ? current : paths.find(path => workspaceKey(path) === current) ?? '', paths,
    ...(state?.trashedPaths !== undefined && { trashedPaths }) }
}
