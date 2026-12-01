import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { readCatalog, saveCustomProvider } from './agents-config.js'

test('custom provider imports and refreshes model-specific input declarations', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'alpha-modalities-'))
  const previous = process.env.ALPHA_DATA_DIR
  process.env.ALPHA_DATA_DIR = dir
  t.after(async () => {
    if (previous === undefined) delete process.env.ALPHA_DATA_DIR
    else process.env.ALPHA_DATA_DIR = previous
    await rm(dir, { recursive: true, force: true })
  })
  const body = { name: 'Relay', protocol: 'openai-responses', baseUrl: 'https://relay.invalid/v1',
    key: 'test-key', models: ['vision', 'text', 'audio-only', 'manual'] }
  let primary: object = { data: [
    { id: 'vision', reasoning: false },
    { id: 'text', reasoning: false, architecture: { input_modalities: ['text'] } },
    { id: 'audio-only', reasoning: false, input_modalities: ['audio'], output_modalities: ['image'] },
  ] }
  let rich: object | undefined = { models: [
    { slug: 'vision', input_modalities: ['image', 'audio', 'text', 'image'] },
    { slug: 'text', input_modalities: ['text', 'image'] },
    { slug: 'manual', input_modalities: ['image'] },
  ] }
  t.mock.method(globalThis, 'fetch', async (url: URL) => !url.searchParams.has('client_version')
    ? Response.json(primary) : rich ? Response.json(rich) : new Response(null, { status: 503 }))
  const source = await saveCustomProvider(body)
  const inputs = async () => (await readCatalog()).configs.find(config => config.source === source)!.importedModels.map(m => m.input)
  assert.deepEqual(await inputs(), [['text', 'image'], ['text'], [], undefined])

  primary = { data: [{ id: 'vision', input_modalities: ['text'] }, { id: 'text' }] }
  rich = undefined
  await saveCustomProvider(body, source)
  assert.deepEqual(await inputs(), [['text'], ['text'], [], undefined])

  await saveCustomProvider({ ...body, key: 'rotated-key' }, source)
  assert.deepEqual(await inputs(), [['text'], undefined, undefined, undefined])
})
