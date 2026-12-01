import assert from 'node:assert/strict'
import test from 'node:test'
import { model } from './agents-config.js'
import { resolveImageInput } from './model-input.js'

test('a selected model’s scoped override and imported declarations take precedence over fallback catalogs', () => {
  const id = 'gpt-6.2-astra'
  const wire = model('different', 'openai-responses', 'https://aiccc.qiseek.com/v1', {})
  const entry = { id, efforts: [], input: wire.input } // explicit text only
  const cache = [entry]
  const config = { model: wire, importedModels: [entry] }
  assert.equal(resolveImageInput({ ...config, imageInputOverrides: { [id]: 'yes' } }, id, cache), true)
  assert.equal(resolveImageInput(config, id, cache), false)
  assert.equal(resolveImageInput({ ...config, importedModels: [] }, id, cache), true) // verified endpoint
  assert.equal(resolveImageInput({ model: { ...wire, baseUrl: 'https://elsewhere.test' }, importedModels: [] }, id, cache), false)
  assert.equal(resolveImageInput({ ...config, imageInputOverrides: { [id]: 'no' } }, 'different', cache), undefined)
  assert.equal(resolveImageInput(config, id.toUpperCase(), cache), undefined)
})

test('Codex and Pi fallbacks resolve exact IDs within the chosen API family, never copying the default model', () => {
  const id = 'catalog-vision'
  const cached = { id, efforts: [], input: ['text', 'image'] as ('text' | 'image')[] }
  for (const api of ['openai-completions', 'openai-responses', 'openai-codex-responses', 'anthropic-messages'] as const) {
    const configured = model('copied-vision', api, 'https://fixture.test', {})
    configured.input = ['text', 'image']
    const config = { model: configured, importedModels: [] }
    assert.equal(resolveImageInput(config, id, [cached]), api === 'anthropic-messages' ? undefined : true)
    assert.equal(resolveImageInput(config, 'copied-vision', [cached]), undefined)
    assert.equal(resolveImageInput(config, 'claude-sonnet-4-6', []), api === 'anthropic-messages' ? true : undefined)
  }
  const openai = { model: model('default', 'openai-responses', 'https://fixture.test', {}), importedModels: [] }
  assert.equal(resolveImageInput(openai, 'gpt-4o', []), true)
  assert.equal(resolveImageInput({ ...openai, imageInputOverrides: { 'gpt-4o': 'no' } }, 'gpt-4o', []), false)
  assert.equal(resolveImageInput(openai, 'constructor', []), undefined)
})
