import type { MediaKind } from './media'

export type GitGroup = 'staged' | 'unstaged' | 'untracked'
export interface GitSelection { group: GitGroup; path: string }
export interface GitChange extends GitSelection { status: string; from?: string; submodule?: boolean; dirtyOnly?: boolean; restoreCommit?: string }
export type GitFileAction = 'stage' | 'unstage' | 'discardFile'
export function canApplyFileAction(action: GitFileAction, file: GitChange) {
  if (file.path.endsWith('/') || file.dirtyOnly) return false
  if (file.status === 'U') return action === 'stage' && file.group === 'unstaged'
  if (action === 'unstage') return file.group === 'staged'
  if (file.group === 'staged') return false
  if (action === 'stage') return true
  return file.group === 'untracked' || (file.submodule ? file.status === 'M' && !!file.restoreCommit : ['M', 'D', 'T'].includes(file.status))
}
export function discardScope(entries: GitChange[]) {
  return entries.filter(item => !item.path.endsWith('/') && (!item.submodule ||
    (item.status === 'M' && item.restoreCommit && !item.dirtyOnly)))
}
export function discardPaths(scope: GitChange[]) {
  return [...new Set(scope.flatMap(file => file.status === 'R' && file.from ? [file.from, file.path] : [file.path]))]
}
export interface GitDiffMedia { kind: MediaKind; side: 'before' | 'after'; url: string }
export interface GitSnapshot { entries: GitChange[]; branch?: string; detachedHead?: string; ahead?: number; behind?: number; message?: string; diff?: { patch?: string; note?: string; media?: GitDiffMedia[] }; submodules?: string[]; discardVersion?: string }
export function commitScope(entries: GitChange[]) {
  const staged = entries.filter(item => item.group === 'staged')
  return staged.length ? staged : entries.filter(item => !item.dirtyOnly)
}
