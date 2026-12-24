import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { completeSimple } from '@earendil-works/pi-ai/compat'
import { providerPresets } from '../shared/provider-presets.js'
import { readPiConfig, saveCustomProvider } from './agents-config.js'
import { discoverAgents } from './agents.js'
import { managerModels } from './manager-models.js'

test('every preset round-trips through the catalog and sends its own model and key via Pi', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'alpha-presets-'))
  const previous = process.env.ALPHA_DATA_DIR
  process.env.ALPHA_DATA_DIR = dir
  t.after(async () => {
    if (previous === undefined) delete process.env.ALPHA_DATA_DIR
    else process.env.ALPHA_DATA_DIR = previous
    await rm(dir, { recursive: true, force: true })
  })
  const calls: Request[] = []
  t.mock.method(globalThis, 'fetch', async (url: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(url, init)
    calls.push(req)
    if (req.method === 'GET') return Response.json({ data: [{ id: 'fixture' }] })
    return Response.json({ error: { type: 'invalid_request_error', message: 'end of wire probe' } }, { status: 400 })
  })
  const routes = { 'anthropic-messages': '/v1/messages', 'openai-completions': '/chat/completions', 'openai-responses': '/responses' }
  for (const preset of providerPresets) {
    calls.length = 0
    const key = 'fixture-' + providerPresets.indexOf(preset)
    const id = preset.model ?? 'fixture'
    const source = await saveCustomProvider({ ...preset, models: [id], key })
    const settings = await readPiConfig(source, id)
    assert.ok(settings)
    assert.equal(settings.model.api, preset.protocol)
    assert.ok(managerModels(await discoverAgents(false)).models.some(item => item.source === source && item.id === id))
    await completeSimple(settings.model, { messages: [{ role: 'user', content: 'hi', timestamp: 0 }] }, { apiKey: settings.key })
    const anthropic = preset.protocol === 'anthropic-messages'
    assert.deepEqual(calls.map(req => req.url.split('?')[0]), [preset.baseUrl + (anthropic ? '/v1/models' : '/models'), preset.baseUrl + routes[preset.protocol]])
    for (const req of calls) {
      assert.equal(req.headers.get('authorization'), anthropic ? null : `Bearer ${key}`)
      assert.equal(req.headers.get('x-api-key'), anthropic ? key : null)
    }
    assert.equal((await calls[1].json()).model, id)
  }
})
