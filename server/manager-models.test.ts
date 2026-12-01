import assert from 'node:assert/strict'
import test from 'node:test'
import type { Discovery } from '../shared/types'
import { resolveManagerChoice } from '../shared/manager-models'
import { managerModels } from './manager-models'

test('Pi uses the imported model catalog and the configured private model', () => {
  const pi: Discovery['agents'][number] = {
    id: 'pi', name: 'Pi', available: true, detail: '',
    defaultModel: 'custom-gateway-model', defaultReasoningEffort: 'medium',
    importedModels: [{ id: 'cached-model', efforts: ['low'] }],
  }
  const discovery: Discovery = { selectedSource: 'codex', sources: [], agents: [pi] }
  assert.deepEqual(managerModels(discovery).models, [
    { id: 'custom-gateway-model', efforts: ['low', 'medium', 'high'] },
    { id: 'cached-model', efforts: ['low'] },
  ])
  pi.importedModels = [{ id: 'custom-gateway-model', efforts: [] }]
  assert.deepEqual(managerModels(discovery).models, pi.importedModels)
  pi.available = false
  assert.deepEqual(managerModels(discovery), { models: [], defaultModel: '' })
})

test('same-name models keep each imported source and its reasoning settings', () => {
  const codex = { source: 'codex', name: 'Codex', defaultModel: 'shared', defaultReasoningEffort: 'low',
    provider: 'openai' } as const
  const discovery: Discovery = { selectedSource: 'codex', sources: [],
    agents: [{ id: 'pi', name: 'Pi', available: true, detail: '', defaultModel: 'shared' }],
    configs: [{ ...codex, importedModels: [{ id: 'shared', efforts: ['low'] }] },
      { ...codex, source: 'claude-desktop', name: 'Claude Desktop', provider: 'anthropic',
        importedModels: [{ id: 'shared', efforts: ['high'] }] }] }
  const catalog = managerModels(discovery)
  assert.deepEqual(catalog.models.map(m => m.source), ['codex', 'claude-desktop'])
  const choice = resolveManagerChoice(catalog, { agent: 'pi', source: 'claude-desktop', model: 'shared', reasoningEffort: 'high' })
  assert.equal(choice.source, 'claude-desktop')
  assert.equal(choice.reasoningEffort, 'high')
  assert.equal(resolveManagerChoice(catalog, { ...choice, source: undefined }).source, 'codex')
})

test('a saved model without a source resolves to its unique provider', () => {
  const catalog = { agent: 'pi', defaultSource: 'codex', defaultModel: 'gpt',
    models: [{ source: 'codex', id: 'gpt', efforts: [] }, { source: 'custom-deepseek', id: 'deepseek-flash', efforts: [] }] } as const
  const choice = resolveManagerChoice({ ...catalog, models: catalog.models.map(m => ({ ...m, efforts: [] })) }, { model: 'deepseek-flash' })
  assert.equal(choice.source, 'custom-deepseek')
  assert.equal(choice.model, 'deepseek-flash')
})
