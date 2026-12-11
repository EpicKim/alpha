import { strict as assert } from 'node:assert'
import test from 'node:test'
import { compactModelsDev, modelsDevEfforts } from './models-dev.js'

test('models.dev vendor levels precede maker and unknown models are not guessed', () => {
  const catalog = compactModelsDev({
    openai: { models: {
      'known': { reasoning_options: [{ type: 'effort', values: ['none', 'low', 'high', 'max'] }] },
      'toggle': { reasoning_options: [{ type: 'toggle' }] },
    } },
    relay: { api: 'https://relay.example/v1', models: {
      'known': { reasoning_options: [{ type: 'effort', values: ['low'] }] },
      'toggle': { reasoning_options: [] },
    } },
  })
  assert.deepEqual(modelsDevEfforts('https://api.openai.com/v1', 'known', catalog), ['low', 'high', 'max'])
  assert.deepEqual(modelsDevEfforts('https://relay.example/v1', 'known', catalog), ['low'])
  assert.deepEqual(modelsDevEfforts('https://other.example/v1', 'known', catalog), ['low', 'high', 'max'])
  assert.deepEqual(modelsDevEfforts('https://relay.example/v1', 'toggle', catalog), [])
  assert.equal(modelsDevEfforts('https://relay.example/v1', 'missing', catalog), undefined)
  assert.throws(() => compactModelsDev({}))
})

test('models.dev finds the model a relay spells its own way', () => {
  const levels = (values: string[]) => ({ reasoning_options: [{ type: 'effort', values }] })
  const catalog = compactModelsDev({
    openai: { models: {
      'gpt-6.2-sol': levels(['none', 'low', 'high']),
      'claude-opus-5.5': levels(['low', 'max']),
      'gemini-3-pro-20251101': levels(['low', 'medium']),
    } },
  })
  for (const id of ['gpt-6.2-sol', 'GPT-6.2-Sol', 'GPT 6.2 Sol', 'openai/gpt-6.2-sol', 'gpt-6-2-sol'])
    assert.deepEqual(modelsDevEfforts('https://relay.example/v1', id, catalog), ['low', 'high'], id)
  // A version's dot, the relay spelling of it, and a snapshot date on either side.
  assert.deepEqual(modelsDevEfforts('https://relay.example/v1', 'claude-opus-5-5', catalog), ['low', 'max'])
  assert.deepEqual(modelsDevEfforts('https://relay.example/v1', 'claude-opus-5p5-20260801', catalog), ['low', 'max'])
  assert.deepEqual(modelsDevEfforts('https://relay.example/v1', 'gemini-3-pro', catalog), ['low', 'medium'])
})

test('startup replaces a malformed cache with an anonymous refreshed catalog', async t => {
  const { mkdtemp, readFile, rm, writeFile } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { startModelsDevCatalog } = await import('./models-dev.js')
  const dir = await mkdtemp(join(tmpdir(), 'alpha-models-dev-'))
  const old = process.env.ALPHA_DATA_DIR
  process.env.ALPHA_DATA_DIR = dir
  t.after(async () => {
    if (old === undefined) delete process.env.ALPHA_DATA_DIR
    else process.env.ALPHA_DATA_DIR = old
    await rm(dir, { recursive: true, force: true })
  })
  const path = join(dir, 'models-dev.json')
  await writeFile(path, '{"version":1,"providers":{"openai":{"models":null}}}')
  let requested = false
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    assert.equal(String(input), 'https://models.dev/api.json')
    assert.equal(init?.headers, undefined)
    requested = true
    return Response.json({ openai: { models: { fresh: {
      reasoning_options: [{ type: 'effort', values: ['low', 'high'] }],
    } } } })
  })
  await startModelsDevCatalog()
  for (let n = 0; n < 100 && !modelsDevEfforts('https://api.openai.com/v1', 'fresh'); n++)
    await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(requested, true)
  assert.deepEqual(modelsDevEfforts('https://api.openai.com/v1', 'fresh'), ['low', 'high'])
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')).providers.openai.models.fresh, ['low', 'high'])
})
