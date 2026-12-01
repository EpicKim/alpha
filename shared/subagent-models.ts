import type { SourceId } from './types'

interface ModelConfig {
  source: SourceId
  defaultModel: string
  enabledModels?: string[]
  availableModels?: string[]
  importedModels: { id: string }[]
}

export function subagentModelIds(config: ModelConfig) {
  return config.enabledModels ?? config.availableModels ?? [config.defaultModel, ...config.importedModels.map(model => model.id)]
}

export function resolveSubagentConfig<T extends ModelConfig>(configs: T[], defaultSource: SourceId | null | undefined,
  source?: SourceId, model?: string): T | undefined {
  const matches = model ? configs.filter(config => subagentModelIds(config).includes(model)) : configs
  return matches.find(config => config.source === source) ?? matches.find(config => config.source === defaultSource) ?? matches[0]
}
