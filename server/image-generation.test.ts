import assert from 'node:assert/strict'
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { saveCustomProvider, setImageRoute } from './agents-config.js'
import { imageTools } from './image-generation.js'
import { withToolInstructions } from './tool-prompt.js'

test('workspace generation and reference edits use the separate image route', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'alpha-images-')))
  const old = process.env.ALPHA_DATA_DIR
  process.env.ALPHA_DATA_DIR = root
  t.after(async () => {
    if (old === undefined) delete process.env.ALPHA_DATA_DIR
    else process.env.ALPHA_DATA_DIR = old
    await rm(root, { recursive: true, force: true })
  })
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aZ1sAAAAASUVORK5CYII='
  const calls: string[] = []
  t.mock.method(globalThis, 'fetch', async (url: URL | string, init: RequestInit) => {
    if (String(url).endsWith('/models')) return Response.json({ data: [] })
    calls.push(String(url))
    assert.equal(new Headers(init.headers).get('authorization'), 'Bearer fixture-key')
    if (init.body instanceof FormData) {
      assert.equal(init.body.get('model'), 'image-model')
      assert.equal((init.body.get('image') as Blob).size, Buffer.from(png, 'base64').length)
    } else assert.equal(JSON.parse(String(init.body)).model, 'image-model')
    return Response.json({ data: [{ b64_json: png }] })
  })
  const source = await saveCustomProvider({ name: 'Relay', protocol: 'openai-responses', key: 'fixture-key', baseUrl: 'https://images.example/v1', models: ['chat-model'] })
  const [automatic] = await imageTools(root)
  await assert.rejects(automatic.execute('empty', { prompt: 'draw' }), /没有可用的生图模型/)
  await setImageRoute({ source, model: 'image-model' })
  const [tool] = await imageTools(root)
  assert.equal(withToolInstructions('subagent', [tool]), 'subagent')
  assert.equal(tool.name, 'generate_image')
  assert.match(tool.description, /configured Alpha image model/)
  const result = await tool.execute('1', { prompt: 'draw' })
  const message = result.content[0]
  assert.equal(message.type, 'text')
  const path = /\((generated-images\/[^)]+)\)/.exec(message.text)![1]
  assert.equal(result.details.imagePath, join(root, path))
  assert.deepEqual(await readFile(join(root, path)), Buffer.from(png, 'base64'))
  const edited = await tool.execute('2', { prompt: 'edit', reference: path })
  assert.notEqual(edited.details.imagePath, result.details.imagePath)
  assert.deepEqual(await readFile(edited.details.imagePath), Buffer.from(png, 'base64'))
  assert.deepEqual(calls, ['https://images.example/v1/images/generations', 'https://images.example/v1/images/edits'])
  await setImageRoute({ source: null })
  assert.deepEqual(await imageTools(root), [])
})
