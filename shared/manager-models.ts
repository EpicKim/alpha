import type { LocalAgentId, ReasoningEffort, SourceId } from './types'

export interface ManagerModels {
  agent?: LocalAgentId
  models: { source?: SourceId; sourceName?: string; id: string; efforts: ReasoningEffort[] }[]
  preferredChoice?: ManagerChoice
  defaultSource?: SourceId
  defaultModel: string
  defaultEffort?: string
}

export interface ManagerChoice {
  agent?: LocalAgentId
  source?: SourceId
  model: string
  reasoningEffort?: ReasoningEffort
}

export function resolveManagerChoice(catalog: ManagerModels, saved: Partial<ManagerChoice> | null): ManagerChoice {
  const candidates = saved && (!saved.agent || saved.agent === catalog.agent)
    ? catalog.models.filter(item => item.id === saved.model) : []
  const match = candidates.find(item => item.source === (saved?.source ?? catalog.defaultSource))
    ?? (!saved?.source && candidates.length === 1 ? candidates[0] : undefined)
  const effort = saved?.reasoningEffort
  return {
    agent: catalog.agent,
    source: match ? match.source : catalog.defaultSource,
    model: match ? match.id : catalog.defaultModel,
    reasoningEffort: match && effort && match.efforts.includes(effort) ? effort : undefined,
  }
}
