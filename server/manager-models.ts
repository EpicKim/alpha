import { AsyncLocalStorage } from 'node:async_hooks'
import { getModels, getSupportedThinkingLevels } from '@earendil-works/pi-ai/compat'
import { standardReasoningEfforts, type Discovery, type LocalAgentId } from '../shared/types'
import type { ManagerChoice, ManagerModels } from '../shared/manager-models'

// Planning, format repair and direct execution are asynchronous parts of the same turn.
export const managerTurnChoice = new AsyncLocalStorage<ManagerChoice>()

export function managerExecution(agent: LocalAgentId) {
  const choice = managerTurnChoice.getStore()
  return choice?.agent === agent ? { source: choice.source, model: choice.model || undefined, reasoningEffort: choice.reasoningEffort } : {}
}

export function managerModels(discovery: Discovery): ManagerModels {
  const pi = discovery.agents.find(item => item.id === 'pi' && item.available)
  if (!pi) return { models: [], defaultModel: '' }
  const models = discovery.configs?.flatMap(config =>
    modelOptions(config, config.provider).map(model => ({ ...model, source: config.source, sourceName: config.name })))
  return {
    agent: 'pi', defaultModel: pi.defaultModel ?? '', defaultEffort: pi.defaultReasoningEffort,
    defaultSource: models?.length ? discovery.selectedSource ?? undefined : undefined,
    models: models?.length ? models : modelOptions(pi, discovery.selectedSource === 'codex' ? 'openai' : 'anthropic'),
  }
}

export function modelOptions(pi: Pick<Discovery['agents'][number], 'defaultModel' | 'defaultReasoningEffort' | 'importedModels'>,
  provider: 'openai' | 'openai-codex' | 'anthropic') {
  const defaultModel = pi.defaultModel ?? ''
  const catalog = getModels(provider)
  const known = catalog.find(model => model.id === defaultModel)
  const models = (pi.importedModels ?? []).map(({ id, efforts }) => ({ id, efforts }))
  if (!models.length && (!defaultModel || known)) {
    models.push(...catalog.map(model => ({
      id: model.id, efforts: standardReasoningEfforts.filter(level => getSupportedThinkingLevels(model).includes(level)),
    })))
  }
  if (!models.some(model => model.id === defaultModel)) {
    const effort = pi.defaultReasoningEffort
    const efforts = known ? standardReasoningEfforts.filter(level => getSupportedThinkingLevels(known).includes(level))
      : defaultModel && effort && !['off', 'none'].includes(effort) ? [...standardReasoningEfforts] : []
    models.unshift({ id: defaultModel, efforts })
  }
  return models
}
