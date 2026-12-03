import type { GitFileAction } from '../shared/git-changes'

export type GitAction = 'commit' | 'push' | 'discard' | 'reviewDiscardFile' | GitFileAction
