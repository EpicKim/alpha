import { commitKey, commitEnabled, type CommitOption } from '../shared/alpha-settings'
import { getPreference, setPreference } from './client-preferences'

export function readCommitOption(option: CommitOption) {
  return commitEnabled(option, getPreference(commitKey(option)))
}

export function saveCommitOption(option: CommitOption, enabled: boolean) {
  return setPreference(commitKey(option), String(enabled))
}
