import type { WorkflowSubagent } from './types'

export const maxAgentAliasLength = 64
export const maxAutoAliasLength = 3

// The editor can infer an alias from the instructions before a model is available.
const roles: [RegExp, string][] = [
  [/需求|产品|用户故事|\brequirements?\b|product manager/i, '产品'],
  [/测试|验收|回归|\b(?:tests?|testing|qa)\b/i, '测试'],
  [/审查|评审|复查|审核|\breview(?:s|ing)?\b/i, '审查员'],
  [/^(?:提交|推送)$|(?:提交|推送)(?:代码|变更|改动|版本)|版本发布|发布版本|\b(?:commits?|git push|release)\b/i, '交付'],
  [/开发|编程|实现|代码|研发|修复|\b(?:implement|develop|code|coding|fix)\b/i, '研发'],
  [/生图|绘图|画图|插画|\billustrat/i, '画师'],
  [/设计|原型|\bdesign\b/i, '设计师'],
  [/研究|调研|资料|\bresearch\b/i, '研究员'],
  [/分析|统计|\banalys[eit]/i, '分析师'],
  [/撰写|写作|文案|初稿|报告|\b(?:write|draft)\b/i, '撰稿人'],
  [/选题|大纲|编辑|校对|\bedit\b/i, '编辑'],
]

type RoleContext = { prompt?: string; agentAlias?: string }

export function normalizeAgentAlias(value?: string): string {
  const alias = value?.trim() ?? ''
  return alias === '专员' ? 'subagent' : alias
}

export function autoAgentAlias(node: RoleContext, suggestion?: string): string {
  const alias = normalizeAgentAlias(suggestion)
  if (alias && (alias === 'subagent' || [...alias].length <= maxAutoAliasLength)) return alias
  for (const description of [node.prompt ?? '', alias]) {
    const match = roles.find(([pattern]) => pattern.test(description))
    if (match) return match[1]
  }
  return 'subagent'
}

export function workflowSubagentAlias(node: RoleContext): string {
  return normalizeAgentAlias(node.agentAlias) || autoAgentAlias(node)
}

function repeated(values: string[]): Set<string> {
  const seen = new Set<string>()
  const duplicates = new Set<string>()
  for (const value of values) {
    if (seen.has(value)) duplicates.add(value)
    seen.add(value)
  }
  return duplicates
}

export function subagentOptionLabels(subagents: readonly Pick<WorkflowSubagent, 'id' | 'agentAlias' | 'prompt'>[]): Map<string, string> {
  const aliases = subagents.map(workflowSubagentAlias)
  const sharedAliases = repeated(aliases)
  const labels = aliases.map((alias, index) => {
    if (!sharedAliases.has(alias)) return alias
    const prompt = Array.from(subagents[index].prompt.trim().replace(/\s+/g, ' '))
    const excerpt = prompt.length > 28 ? prompt.slice(0, 28).join('') + '…' : prompt.join('')
    return excerpt ? alias + ' · ' + excerpt : alias
  })
  const sharedLabels = repeated(labels)
  return new Map(subagents.map((node, index) => {
    const label = labels[index]
    const needsNumber = sharedAliases.has(aliases[index]) && sharedLabels.has(label)
    return [node.id, needsNumber ? `${label}（${index + 1}）` : label]
  }))
}
