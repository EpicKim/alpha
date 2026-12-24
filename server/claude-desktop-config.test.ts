import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { completeSimple } from '@earendil-works/pi-ai/compat'
import { desktopCredentials } from './claude-desktop-config.js'

test('Desktop imports the applied configLibrary entry and its model list', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'alpha-desktop-'))
  const previous = process.env.CLAUDE_DESKTOP_CONFIG_DIR
  process.env.CLAUDE_DESKTOP_CONFIG_DIR = directory
  t.after(async () => {
    if (previous === undefined) delete process.env.CLAUDE_DESKTOP_CONFIG_DIR
    else process.env.CLAUDE_DESKTOP_CONFIG_DIR = previous
    await rm(directory, { recursive: true, force: true })
  })
  const library = join(directory, 'configLibrary')
  await mkdir(library)
  const save = (name: string, config: object) => writeFile(join(library, name + '.json'), JSON.stringify(config))
  await save('first', { inferenceProvider: 'anthropic', inferenceAnthropicApiKey: 'direct' })
  await save('selected', {
    inferenceProvider: 'gateway', inferenceGatewayApiKey: 'gateway-key',
    inferenceGatewayBaseUrl: 'https://gateway.example/custom/', defaultModelEffort: 'medium',
    inferenceModels: [{ name: 'writer', maxEffort: 'medium' }, 'editor'],
  })
  await save('_meta', { appliedId: 'selected' })
  const gateway = await desktopCredentials()
  assert.equal(gateway.model.id, 'writer')
  assert.equal(gateway.model.api, 'anthropic-messages')
  assert.equal(gateway.model.baseUrl, 'https://gateway.example/custom')
  assert.equal(gateway.model.headers?.Authorization, 'Bearer gateway-key')
  assert.equal(gateway.model.headers?.['x-api-key'], null)
  assert.equal(gateway.thinkingLevel, 'medium')
  assert.deepEqual(gateway.importedModels, [{ id: 'writer', efforts: ['low', 'medium'] }, { id: 'editor', efforts: [] }])

  await save('_meta', { appliedId: 'first' })
  const direct = await desktopCredentials()
  assert.equal(direct.key, 'direct')
  assert.equal(direct.model.baseUrl, 'https://api.anthropic.com')
  assert.equal(direct.model.headers?.Authorization, null)
  assert.equal(direct.model.headers?.['x-api-key'], 'direct')

  // Exercise the SDK's header merging, including its implicit environment credentials.
  const previousToken = process.env.ANTHROPIC_AUTH_TOKEN
  process.env.ANTHROPIC_AUTH_TOKEN = 'other-client-token'
  t.after(() => {
    if (previousToken === undefined) delete process.env.ANTHROPIC_AUTH_TOKEN
    else process.env.ANTHROPIC_AUTH_TOKEN = previousToken
  })
  const requests: { auth: string | null; key: string | null }[] = []
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    const headers = new Headers(init.headers)
    requests.push({ auth: headers.get('authorization'), key: headers.get('x-api-key') })
    return Response.json({ error: { type: 'invalid_request_error', message: 'offline fixture' } }, { status: 400 })
  })
  for (const config of [gateway, direct]) {
    await completeSimple(config.model, { messages: [{ role: 'user', content: '测试', timestamp: 0 }] }, { apiKey: config.key })
  }
  assert.deepEqual(requests, [{ auth: 'Bearer gateway-key', key: null }, { auth: null, key: 'direct' }])

  await save('_meta', { appliedId: '../elsewhere' })
  await assert.rejects(desktopCredentials, /标识无效/)
  await save('_meta', {})
  await assert.rejects(desktopCredentials, /启用 API Key/)
})
