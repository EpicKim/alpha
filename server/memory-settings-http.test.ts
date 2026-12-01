import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { memorySettingsRoute, type MemorySettings } from '../shared/memory-settings.js'
import { HttpError, json } from './http.js'
import { memorySettingsRequest } from './memory-settings-http.js'

test('memory settings require the last-read version and preserve external edits on conflict', async t => {
  const root = await mkdtemp(join(tmpdir(), 'alpha-memory-api-'))
  const directory = join(root, 'store')
  const previous = process.env.ALPHA_DATA_DIR
  process.env.ALPHA_DATA_DIR = join(root, 'ambient')
  t.after(async () => {
    if (previous === undefined) delete process.env.ALPHA_DATA_DIR
    else process.env.ALPHA_DATA_DIR = previous
    await rm(root, { recursive: true, force: true })
  })
  const server = createServer(async (req, res) => {
    try {
      await memorySettingsRequest(req, res, directory)
    } catch (err) {
      json(res, err instanceof HttpError ? err.status : 500, { error: (err as Error).message })
    }
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())))
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api${memorySettingsRoute}`
  const get = async (): Promise<MemorySettings> => {
    const response = await fetch(url)
    assert.equal(response.status, 200)
    return response.json()
  }
  const put = (body: unknown) => fetch(url, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  })

  const initial = await get()
  assert.equal(initial.content, '')
  assert.equal(initial.path, join(directory, 'MEMORY.md'))
  for (const invalid of [{ content: 'unversioned' }, { content: 2, version: initial.version }, []])
    assert.equal((await put(invalid)).status, 400)
  assert.deepEqual(await get(), initial)
  const unsupported = await fetch(url, { method: 'DELETE' })
  assert.equal(unsupported.status, 405)
  assert.equal(unsupported.headers.get('allow'), 'GET, PUT')

  const content = '# 偏好\n\n- 🌱\n'
  const saved = await put({ content, version: initial.version })
  assert.equal(saved.status, 200)
  const edited = await get()
  assert.deepEqual(await saved.json(), edited)
  assert.equal(edited.content, content)
  assert.notEqual(edited.version, initial.version)

  await writeFile(edited.path, 'external edit\n')
  const conflict = await put({ content: 'outdated draft', version: edited.version })
  assert.equal(conflict.status, 409)
  assert.ok((await conflict.json()).error)
  const latest = await get()
  assert.equal(latest.content, 'external edit\n')
  assert.equal((await put({ content: '', version: latest.version })).status, 200)
  assert.equal((await get()).content, '')
})
