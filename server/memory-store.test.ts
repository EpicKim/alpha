import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import test, { type TestContext } from 'node:test'
import { memoryLimit, readMemory, saveMemory, updateMemory } from './memory-store.js'

async function directory(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'alpha-memory-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

test('a fresh store uses the configured data directory and round-trips exact Markdown', async t => {
  const dir = join(await directory(t), 'data')
  const previous = process.env.ALPHA_DATA_DIR
  process.env.ALPHA_DATA_DIR = dir
  t.after(() => {
    if (previous === undefined) delete process.env.ALPHA_DATA_DIR
    else process.env.ALPHA_DATA_DIR = previous
  })
  const empty = await readMemory()
  assert.equal(empty.path, join(dir, 'MEMORY.md'))
  assert.equal(empty.content, '')
  assert.ok(empty.version)
  const markdown = '\uFEFF<!-- goat:manager-agent=pi -->\r\n# 示例\r\n\r\n  保留缩进。\r\n'
  const saved = await saveMemory(markdown, empty.version)
  assert.notEqual(saved.version, empty.version)
  assert.equal(await readFile(empty.path, 'utf8'), markdown)
  assert.deepEqual(await readMemory(), saved)
  await writeFile(empty.path, '外部编辑')
  await assert.rejects(saveMemory('', saved.version), { statusCode: 409, message: new RegExp(`4/${memoryLimit}.*\\n外部编辑`) })
  const edited = await readMemory()
  assert.equal(edited.content, '外部编辑')
  assert.equal((await saveMemory('', edited.version)).content, '')
})

test('only MEMORY.md supplies memory on first use', async t => {
  for (const content of [undefined, 'current']) {
    const dir = await directory(t)
    const legacy = join(dir, 'MANAGER.md')
    const original = Buffer.from([0xff])
    await writeFile(legacy, original)
    if (content !== undefined) await writeFile(join(dir, 'MEMORY.md'), content)
    assert.equal((await readMemory(dir)).content, content ?? '')
    assert.deepEqual(await readFile(legacy), original)
  }
})

test('oversized memory files remain readable and can shrink over several writes', async t => {
  const dir = await directory(t)
  const existing = '🐐'.repeat(18000)
  const second = '字'.repeat(24000)
  await writeFile(join(dir, 'MEMORY.md'), existing + '\n§\n' + second)
  const current = await readMemory(dir)
  assert.equal(current.content, existing + '\n§\n' + second)
  assert.deepEqual(await readMemory(dir), current)
  const smaller = await saveMemory(current.content.slice(0, -1), current.version, dir)
  await assert.rejects(saveMemory(current.content, smaller.version, dir), { statusCode: 400 })
  await assert.rejects(updateMemory({ action: 'replace', old_text: '字', content: second }, dir), { statusCode: 400 })
  assert.equal((await updateMemory({ action: 'replace', old_text: '字', content: 'short' }, dir)).content,
    existing + '\n§\nshort')
  assert.equal((await updateMemory({ action: 'remove', old_text: 'short' }, dir)).content, existing)
  assert.equal((await readMemory(dir)).content, existing)
})

test('invalid memory files produce actionable errors', async t => {
  const dir = await directory(t)
  const path = join(dir, 'MEMORY.md')
  await writeFile(path, Buffer.from([0xc3]))
  await assert.rejects(readMemory(dir), { statusCode: 400, message: /MEMORY\.md.*UTF-8/ })
  await rm(path)
  await mkdir(path)
  await assert.rejects(readMemory(dir), { statusCode: 500, message: /MEMORY\.md/ })
})

test('overlapping edits apply to the latest content and only one stale editor can save', async t => {
  const dir = await directory(t)
  const { version } = await readMemory(dir)
  const saves = await Promise.allSettled(['first', 'second'].map(text => saveMemory(text, version, dir)))
  assert.equal(saves.filter(s => s.status === 'fulfilled').length, 1)
  assert.equal(saves.find(s => s.status === 'rejected')?.reason.statusCode, 409)
  const entries = Array.from({ length: 24 }, (_, i) => `fact ${i}`)
  await Promise.all(entries.map(content => updateMemory({ action: 'add', content }, dir)))
  const saved = await readMemory(dir)
  assert.deepEqual(saved.content.split('\n§\n').slice(1), entries)
  const newer = updateMemory({ action: 'add', content: 'tool edit' }, dir)
  const stale = saveMemory('editor', saved.version, dir)
  await Promise.all([newer, assert.rejects(stale, { statusCode: 409 })])
})

test('independent processes retain every tool edit on first use', async t => {
  const dir = await directory(t)
  const script = `
    const { updateMemory } = await import(process.argv[1])
    for (let i = 0; i < 16; i++) await updateMemory({ action: 'add', content: process.argv[2] + i })
  `
  const prefixes = ['first-', 'second-']
  const module = new URL('./memory-store.ts', import.meta.url).href
  await Promise.all(prefixes.map(prefix => promisify(execFile)(process.execPath,
    ['--import', 'tsx', '--input-type=module', '-e', script, module, prefix], { env: { ...process.env, ALPHA_DATA_DIR: dir } })))
  const entries = (await readMemory(dir)).content.split('\n§\n')
  const expected = prefixes.flatMap(prefix => Array.from({ length: 16 }, (_, i) => prefix + i))
  assert.deepEqual(entries.sort(), expected.sort())
})

test('case-sensitive matching counts entries and preserves mixed separators around whole-entry edits', async t => {
  const dir = await directory(t)
  const first = '\uFEFF  first Alpha\r\n'
  const middle = 'Alpha [x]+ [x]+\r\n🐐  '
  const last = 'last § line\n'
  const original = first + '\r\n§\r\n' + middle + '\n§\n' + last
  const { version } = await readMemory(dir)
  const saved = await saveMemory(original, version, dir)
  for (const [old_text, reason] of [
    ['alpha', '未找到'], ['🐐  \n§\nlast', '未找到'], ['Alpha', '匹配 2 个条目'],
  ]) {
    await assert.rejects(updateMemory({ action: 'remove', old_text }, dir), (err: unknown) => {
      assert.ok(err instanceof Error && 'statusCode' in err)
      assert.equal(err.statusCode, 409)
      assert.ok(err.message.includes(reason))
      assert.ok(err.message.includes(original))
      assert.ok(err.message.includes(`${[...original].length}/${memoryLimit}`))
      return true
    })
    assert.deepEqual(await readMemory(dir), saved)
  }
  const replaced = await updateMemory({ action: 'replace', old_text: '[x]+', content: '$&$1' }, dir)
  assert.equal(replaced.content, first + '\r\n§\r\n$&$1\n§\n' + last)
  const removed = await updateMemory({ action: 'remove', old_text: '$1' }, dir)
  assert.equal(removed.content, first + '\r\n§\r\n' + last)
  assert.equal((await updateMemory({ action: 'remove', old_text: 'last' }, dir)).content, first)
})

test('two edits targeting the same old entry give the stale caller the latest entry and capacity', async t => {
  const dir = await directory(t)
  await updateMemory({ action: 'add', content: 'original fact' }, dir)
  const replace = updateMemory({ action: 'replace', old_text: 'original', content: 'new fact' }, dir)
  const remove = updateMemory({ action: 'remove', old_text: 'original' }, dir)
  await Promise.all([replace, assert.rejects(remove, { statusCode: 409, message: new RegExp(`8/${memoryLimit}.*\\nnew fact`) })])
  assert.equal((await readMemory(dir)).content, 'new fact')
})

test('tool content cannot introduce another entry, including at either edge', async t => {
  const dir = await directory(t)
  const saved = await updateMemory({ action: 'add', content: 'original' }, dir)
  for (const action of ['add', 'replace'] as const) {
    for (const content of ['a\n§\nb', 'a\r\n§\r\nb', '§\nnext', 'last\r\n§', '§']) {
      await assert.rejects(updateMemory({ action, content, old_text: 'original' }, dir), { statusCode: 400 })
    }
  }
  assert.deepEqual(await readMemory(dir), saved)
})

test('removing whole entries cleans up the adjoining separator', async t => {
  const dir = await directory(t)
  for (const content of ['first', 'middle\nline', 'third', 'last']) await updateMemory({ action: 'add', content }, dir)
  for (const [old_text, expected] of [['middle\nline', 'first\n§\nthird\n§\nlast'], ['first', 'third\n§\nlast'], ['last', 'third'], ['third', '']]) {
    assert.equal((await updateMemory({ action: 'remove', old_text }, dir)).content, expected)
  }
})

test('capacity counts Unicode code points including separators and rejects incomplete operations', async t => {
  const dir = await directory(t)
  const { version } = await readMemory(dir)
  const almostFull = '🐐'.repeat(memoryLimit - 4)
  await saveMemory(almostFull, version, dir)
  const fill = updateMemory({ action: 'add', content: '终' }, dir)
  const staleAdd = updateMemory({ action: 'add', content: '另' }, dir)
  const [full] = await Promise.all([fill, assert.rejects(staleAdd, (err: unknown) => {
    assert.ok(err instanceof Error && 'statusCode' in err)
    assert.equal(err.statusCode, 400)
    assert.ok(err.message.includes(`${memoryLimit}/${memoryLimit}`))
    assert.ok(err.message.includes(almostFull + '\n§\n终'))
    return true
  })])
  assert.equal([...full.content].length, memoryLimit)
  assert.deepEqual(await updateMemory({ action: 'add', content: '终' }, dir), full)
  for (const content of [full.content + '!', undefined, 1, '\uD800']) {
    await assert.rejects(saveMemory(content, full.version, dir), { statusCode: 400 })
  }
  await assert.rejects(saveMemory('', undefined, dir), { statusCode: 400 })
  for (const change of [
    { action: 'add', content: 'another' }, { action: 'add', content: ' ' }, { action: 'replace', content: 'x' },
    { action: 'remove', old_text: '' }, { action: 'replace', old_text: '终', content: 'two' },
  ] as const) await assert.rejects(updateMemory(change, dir), { statusCode: 400 })
  assert.deepEqual(await readMemory(dir), full)
})
