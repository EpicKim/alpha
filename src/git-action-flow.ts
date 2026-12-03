import type { GitFileAction } from '../shared/git-changes'

export type GitAction = 'message' | 'commit' | 'push' | 'discard' | 'reviewDiscardFile' | GitFileAction

export function commitTurnText(push: boolean) {
  return push ? '提交并且push' : '提交'
}
