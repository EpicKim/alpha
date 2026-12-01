import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { validateToolArguments } from '@mariozechner/pi-ai'
import { workspaceTools } from './agents-tools'

test('specialists make exact concurrent edits without rewriting other changes', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'alpha-code-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const cwd = join(root, 'workspace')
  await mkdir(cwd)
  const path = 'a.txt'
  const file = join(cwd, path)
  await writeFile(file, '\uFEFFone\r\ntwo\r\nrepeat repeat\r\n')
  const tools = workspaceTools(cwd)
  const edit = tools.find(tool => tool.name === 'edit_file')!
  await assert.rejects(edit.execute('id', { path, oldText: 'repeat', newText: 'oops' }), /匹配多处/)
  await assert.rejects(edit.execute('id', { path, oldText: 'three', newText: 'oops' }), /没有找到/)
  const edits = await Promise.all(['one', 'two'].map(oldText => edit.execute('id', { path, oldText, newText: oldText.toUpperCase() })))
  for (const [index, call] of edits.entries()) {
    const { added, deleted, patch } = call.details.diff
    assert.deepEqual([added, deleted], [1, 1])
    const word = ['one', 'two'][index]
    assert.match(patch, new RegExp('^-\\uFEFF?' + word + '\\r?$', 'm'))
    assert.match(patch, new RegExp('^\\+\\uFEFF?' + word.toUpperCase() + '\\r?$', 'm'))
  }
  const write = tools.find(tool => tool.name === 'write_file')!
  const args = { path: 'new.txt', content: 'first\nsecond' }
  const created = (await write.execute('new', args)).details.diff
  assert.deepEqual([created.added, created.deleted], [2, 0])
  assert.match(created.patch, /^\+first\n\+second$/m)
  assert.equal((await write.execute('same', args)).details.diff, undefined)
  const emptied = (await write.execute('empty', { ...args, content: '' })).details.diff
  assert.deepEqual([emptied.added, emptied.deleted], [0, 2])
  assert.match(emptied.patch, /^-first\n-second$/m)
  const large = (await write.execute('large', { ...args, content: 'large change\n'.repeat(20000) })).details.diff
  assert.equal(large.added, 20000)
  assert.ok(large.truncated)
  assert.match(large.patch, /^@@ -0,0 \+1,20000 @@\n\+large change/)
  assert.equal(await readFile(file, 'utf8'), '\uFEFFONE\r\nTWO\r\nrepeat repeat\r\n')
})

test('batch edits are matched against one original and written only when every replacement is valid', async t => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'alpha-batch-edit-')))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const path = 'sample.txt'
  const file = join(cwd, path)
  const original = '\uFEFFalpha beta\r\ngamma repeat repeat\r\n'
  await writeFile(file, original)
  const edit = workspaceTools(cwd).find(item => item.name === 'edit_file')!
  const replace = (oldText: string, newText = '') => ({ oldText, newText })
  const legacy = edit.prepareArguments!({ path, ...replace('alpha', 'gamma') })
  assert.deepEqual(legacy, { path, edits: [replace('alpha', 'gamma')] })
  const call = { type: 'toolCall' as const, name: edit.name, id: 'batch' }
  assert.deepEqual(validateToolArguments(edit, { ...call, arguments: legacy }), legacy)
  const invalidBatches = [
    { edits: [], error: /至少需要一项/ },
    { edits: [replace('alpha', 'brand new'), replace('brand new')], error: /没有找到/ },
    { edits: [replace('alpha'), replace('repeat')], error: /匹配多处/ },
    { edits: [replace('alpha beta'), replace('beta')], error: /重叠/ },
    { edits: [replace('alpha'), replace('alpha')], error: /重叠/ },
  ]
  for (const { edits, error } of invalidBatches) {
    await assert.rejects(edit.execute(call.id, { path, edits }), error)
    assert.equal(await readFile(file, 'utf8'), original)
  }
  const args = { path, edits: [replace('gamma', 'beta'), replace(' beta'), replace('alpha', 'gamma')] }
  const validated = validateToolArguments(edit, { ...call, arguments: args })
  const result = await edit.execute(call.id, validated)
  assert.equal(result.details.resultSummary, '已替换 3 处')
  assert.deepEqual([result.details.diff.added, result.details.diff.deleted], [2, 2])
  assert.equal(await readFile(file, 'utf8'), '\uFEFFgamma\r\nbeta repeat repeat\r\n')
})
