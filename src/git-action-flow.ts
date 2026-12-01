import { t } from './locale'
import type { GitChange, GitFileAction, GitSnapshot } from '../shared/git-changes'

export type GitAction = 'message' | 'commit' | 'push' | 'discard' | 'reviewDiscardFile' | GitFileAction
type Input = Pick<GitSnapshot, 'branch' | 'detachedHead' | 'ahead' | 'discardVersion'> & { scope: GitChange[]; message: string }

export async function runGitAction(action: GitAction, input: Input, autoCommit: boolean, autoPush: boolean,
  send: (action: GitAction, input: Input) => Promise<GitSnapshot>,
  applied: (action: GitAction, snapshot: GitSnapshot) => void) {
  let stage = action
  let committed = false
  async function step(next: GitAction, data: Input) {
    stage = next
    const snapshot = await send(next, data)
    applied(next, snapshot)
    return snapshot
  }
  try {
    if (action !== 'message' && action !== 'commit') { await step(action, input); return }
    if (action === 'message') {
      const generated = await step('message', input)
      if (!generated.message?.trim()) throw new Error(t('生成的提交说明为空，请重试或手动填写。', 'The generated commit message is empty. Try again or enter one manually.'))
      if (!autoCommit) return
      input = { ...input, message: generated.message }
    }
    const result = await step('commit', input)
    committed = true
    if (autoPush) await step('push', { ...input, branch: input.branch, ahead: result.ahead })
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : t('Git 操作失败。', 'Git operation failed.')
    const prefix = committed ? t('提交成功，但推送失败：', 'Commit succeeded, but push failed: ') : stage === 'commit' ? t('提交失败：', 'Commit failed: ') : ''
    throw new Error(prefix + detail)
  }
}
