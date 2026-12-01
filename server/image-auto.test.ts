import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { fetchProviderModels } from './agents-config.js'
import { resolveAutoImageRoute } from './image-auto.js'

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'alpha-image-auto-'))
  const previous = process.env.ALPHA_DATA_DIR
  process.env.ALPHA_DATA_DIR = dir
  t.after(async () => {
    if (previous === undefined) delete process.env.ALPHA_DATA_DIR
    else process.env.ALPHA_DATA_DIR = previous
    await rm(dir, { recursive: true, force: true })
  })
}
function provider(n: number, id = 'chat') {
  return { source: `custom-00000000-0000-0000-0000-${String(n).padStart(12, '0')}` as const, key: 'test',
    model: { api: 'openai-responses', baseUrl: `https://${n}.example.invalid/v1`, id }, importedModels: [{ id }] }
}

test('settings discovers Images candidates after the chat cap; runtime uses its cache, including explicit exclusions', async t => {
  await fixture(t)
  const p = provider(1, 'gpt-image-99')
  const data = [...Array.from({ length: 256 }, (_, i) => ({ id: `chat-${i}` })),
    { id: 'gpt-image-99', supported_endpoints: ['/chat/completions'] }, { id: 'gemini-3-flash-image' },
    { id: 'flux-video' }, { id: 'flux-vision', output_modalities: ['text'] },
    { id: 'painter', modalities: { output: ['image'] } }, { id: 'artist', supported_endpoints: ['/images/generations'] }]
  const mock = t.mock.method(globalThis, 'fetch', async () => Response.json({ data }))
  assert.deepEqual(await fetchProviderModels({ ...p.model, protocol: p.model.api, key: p.key, kind: 'image' }), { models: ['painter', 'artist'], truncated: false })
  assert.deepEqual(await resolveAutoImageRoute([p]), { source: p.source, model: 'painter' })
  assert.equal(mock.mock.callCount(), 1)
})

test('supersession precedes held provider, family cost inheritance, then date', async t => {
  await fixture(t)
  const [old, newer, other] = [provider(1), provider(2), provider(3)]
  const lists = [[{ id: 'gpt-image-2', price: { input: 2, output: 3 } }],
    [{ id: 'gpt-image-2.6-flare' }, { id: 'vendor/gpt-image-2.6-sunburst' }],
    [{ id: 'flux-before', price: { input: 1, output: 1 }, released: '2026-01-05' },
      { id: 'flux-after', price: { input: 2, output: 0 }, created: 1800000000 }]]
  const mock = t.mock.method(globalThis, 'fetch', async (url: URL) => Response.json({ data: lists[Number(url.hostname[0]) - 1] }))
  assert.deepEqual(await resolveAutoImageRoute([old, newer, other], old.source), { source: other.source, model: 'flux-after' })
  assert.deepEqual(await resolveAutoImageRoute([old, newer, other], newer.source), { source: newer.source, model: 'vendor/gpt-image-2.6-sunburst' })
  lists[2] = [{ id: 'flux-before', price: { input: 4, output: 3 }, released: '2026-01-05' }]
  await fetchProviderModels({ ...other.model, protocol: other.model.api, key: other.key })
  assert.deepEqual(await resolveAutoImageRoute([old, newer, other]), { source: newer.source, model: 'vendor/gpt-image-2.6-sunburst' })
  assert.equal(mock.mock.callCount(), 4)
})

test('saved models survive a failed listing; cold requests coalesce and unsupported sources are skipped', async t => {
  await fixture(t)
  const p = provider(1)
  const mock = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 503 }))
  assert.deepEqual(await Promise.all([resolveAutoImageRoute([p]), resolveAutoImageRoute([p])]), [undefined, undefined])
  p.importedModels.push({ id: 'relay/dall-e-3' })
  assert.deepEqual(await resolveAutoImageRoute([p]), { source: p.source, model: 'relay/dall-e-3' })
  assert.equal(await resolveAutoImageRoute([{ ...p, source: 'codex' }, { ...p, model: { ...p.model, api: 'anthropic-messages' } }]), undefined)
  assert.equal(mock.mock.callCount(), 1)
})
