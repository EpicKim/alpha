import { workspaceKey } from './workspace'

export const replyLanguagePrefix = 'alpha.manager.replyLanguage.'
export const displayLanguages = ['zh-CN', 'en'] as const
export const replyLanguages = ['auto', ...displayLanguages] as const
export type Language = typeof displayLanguages[number]
export type ReplyLanguage = typeof replyLanguages[number]
export const commitDefaults = {
  autoReview: false,
  autoGenerateCommitMessage: true,
  autoCommitAfterGenerate: false,
  autoPushAfterCommit: false,
} as const
export type CommitOption = keyof typeof commitDefaults
export const commitLabels = {
  autoReview: ['自动审查并修复', 'Auto-review and fix'],
  autoGenerateCommitMessage: ['自动生成提交说明', 'Generate commit messages automatically'],
  autoCommitAfterGenerate: ['生成提交信息后自动提交', 'Commit after generating a message'],
  autoPushAfterCommit: ['提交后自动推送', 'Push after committing'],
} as const satisfies Record<CommitOption, readonly [string, string]>
export const displayLanguageKey = 'alpha.language'
export const replyLanguageKey = (path?: string) => replyLanguagePrefix + workspaceKey(path)
export const commitKey = (option: CommitOption) => `alpha.manager.${option}`
export const displayLanguage = (value?: string | null): Language => value === 'en' ? 'en' : 'zh-CN'
export const replyLanguage = (value?: string | null): ReplyLanguage => value === 'zh-CN' || value === 'en' ? value : 'auto'
export const commitEnabled = (option: CommitOption, value?: string | null) => commitDefaults[option] ? value !== 'false' : value === 'true'
