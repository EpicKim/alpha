import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { readMemory } from './memory-store.js'
import { memoryTool } from './memory-tool.js'

async function sessions(t: TestContext, initial: string) {
  const directory = await mkdtemp(join(tmpdir(), 'alpha-memory-entries-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  await writeFile(join(directory, 'MEMORY.md'), initial)
  const { content } = await readMemory(directory)
  return { directory, first: memoryTool(content, directory), second: memoryTool(content, directory) }
}

for (const action of ['replace', 'remove'] as const) {
  test(`stale ${action} conflicts while old_text still matches, then succeeds after review`, async t => {
    const { directory, first, second } = await sessions(t, 'digest weekly\n§\nmetric units')
    const current = 'digest weekly on Friday\n§\nmetric units'
    await first.execute('edit', { action: 'replace', old_text: 'digest weekly', content: 'digest weekly on Friday' })
    const change = action === 'replace'
      ? { action, old_text: 'digest weekly', content: 'digest monthly' }
      : { action, old_text: 'digest weekly' }
    await assert.rejects(second.execute('stale', change), { statusCode: 409, message: /digest weekly on Friday\n§\nmetric units$/ })
    assert.equal((await readMemory(directory)).content, current)

    const expected = action === 'replace' ? 'digest monthly\n§\nmetric units' : 'metric units'
    const retry = await second.execute('retry', change)
    assert.deepEqual(retry.content, [{ type: 'text', text: expected }])
    assert.equal((await readMemory(directory)).content, expected)
  })
}

test('concurrent edits to different entries merge and the success result becomes the session snapshot', async t => {
  const { directory, first, second } = await sessions(t, 'digest weekly\r\n§\r\nmetric units')
  const [, merged] = await Promise.all([
    first.execute('digest', { action: 'replace', old_text: 'digest', content: 'digest monthly' }),
    second.execute('units', { action: 'replace', old_text: 'units', content: 'imperial units' }),
  ])
  assert.deepEqual(merged.content, [{ type: 'text', text: 'digest monthly\r\n§\r\nimperial units' }])
  await second.execute('reviewed', { action: 'remove', old_text: 'digest' })
  assert.equal((await readMemory(directory)).content, 'imperial units')
})
