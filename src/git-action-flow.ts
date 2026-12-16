import type { GitFileAction } from '../shared/git-changes'

export type GitAction = 'commit' | 'push' | 'pull' | 'discard' | 'reviewDiscardFile' | GitFileAction
