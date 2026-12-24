import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { validateToolArguments } from '@earendil-works/pi-ai/compat'
import { workspaceTools } from './agents-tools'

test('grep respects ignored paths with a glob and preserves context at the match limit', async t => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'alpha-grep-')))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const grep = workspaceTools(cwd, { readOnly: true }).find(tool => tool.name === 'grep')!
  await mkdir(join(cwd, '.git'))
  await mkdir(join(cwd, 'src'))
  await writeFile(join(cwd, '.gitignore'), 'ignored.ts\n')
  for (const file of ['.git/index.ts', 'src/ignored.ts', 'src/other.js', 'src/main.ts']) {
    await writeFile(join(cwd, file), 'before\nCall(\nafter\n')
  }
  const input = { pattern: 'call(', literal: true, ignoreCase: true, glob: '**/*.ts' }
  const search = async (args: object) => (await grep.execute('id', { ...input, ...args })).content[0]
  assert.deepEqual(await search({}), { type: 'text', text: 'src/main.ts:2: Call(' })
  await mkdir(join(cwd, '.hidden'))
  await writeFile(join(cwd, '.hidden/file.ts'), 'Call(\n')
  assert.deepEqual(await search({ glob: '**/file.ts' }), { type: 'text', text: '.hidden/file.ts:1: Call(' })
  await writeFile(join(cwd, 'src/main.ts'), 'before\nCall(\nafter\nCall(\n')
  const result = await search({ path: 'src', context: 1, limit: 1 })
  assert.equal(result.type, 'text')
  assert.match(result.text, /^src\/main.ts-1- before\nsrc\/main.ts:2: Call\(\nsrc\/main.ts-3- after\n\[.*上限.*\]$/)
  await assert.rejects(search({ path: '..' }), /outside the workspace/)
})

test('specialists make exact concurrent edits without rewriting other changes', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'alpha-code-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const cwd = join(root, 'workspace')
  await mkdir(cwd)
  const path = 'a.txt'
  const file = join(cwd, path)
  await writeFile(file, '\uFEFFone\r\ntwo\r\nrepeat repeat\r\n')
  const tools = workspaceTools(cwd)
  const edit = tools.find(tool => tool.name === 'edit')!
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
  const write = tools.find(tool => tool.name === 'write')!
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
  const edit = workspaceTools(cwd).find(item => item.name === 'edit')!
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

test('edit matches LF and CRLF interchangeably and writes the original line endings', async t => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'alpha-edit-eol-')))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const path = 'sample.txt'
  const file = join(cwd, path)
  const edit = workspaceTools(cwd).find(tool => tool.name === 'edit')!
  for (const [original, input] of [['\r\n', '\n'], ['\n', '\r\n']]) {
    await writeFile(file, ['\uFEFF头', 'a', 'b', 'tail'].join(original))
    await edit.execute('eol', { path, edits: [
      { oldText: 'tail', newText: `last${input}line` },
      { oldText: `a${input}b`, newText: `x${input}y${input}z` },
    ] })
    assert.equal(await readFile(file, 'utf8'), ['\uFEFF头', 'x', 'y', 'z', 'last', 'line'].join(original))
  }
  const mixed = 'head\r\na\nb\r\nc\nuntouched\r\nend'
  await writeFile(file, mixed)
  await edit.execute('mixed', { path, edits: [{ oldText: 'a\r\nb\nc', newText: 'x\ny\nz' }] })
  assert.equal(await readFile(file, 'utf8'), 'head\r\nx\ny\r\nz\nuntouched\r\nend')
})

test('edit preserves mixed line endings on context lines shifted by an insertion or deletion', async t => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'alpha-edit-eol-')))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const path = 'mixed.txt'
  const file = join(cwd, path)
  const edit = workspaceTools(cwd).find(tool => tool.name === 'edit')!
  const original = 'head\na\r\nb\nc\r\nend'
  await writeFile(file, original)
  await edit.execute('insert', { path, edits: [{ oldText: 'a\nb\nc', newText: 'extra\na\nb\nc' }] })
  assert.equal(await readFile(file, 'utf8'), 'head\nextra\r\na\r\nb\nc\r\nend')
  await edit.execute('delete', { path, edits: [{ oldText: 'extra\na\nb\nc', newText: 'a\nb\nc' }] })
  assert.equal(await readFile(file, 'utf8'), original)
})

test('edit rejects ambiguous or overlapping matches across newline styles before writing', async t => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'alpha-edit-eol-')))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const path = 'sample.txt'
  const file = join(cwd, path)
  const original = 'start\r\na\nb\r\na\r\nb\nend'
  await writeFile(file, original)
  const edit = workspaceTools(cwd).find(tool => tool.name === 'edit')!
  for (const [targets, error] of [
    [['start', 'a\nb'], /匹配多处/],
    [['start\na', 'a\r\nb\na'], /重叠/],
    [['start \na'], /没有找到/],
  ] as const) {
    await assert.rejects(edit.execute('invalid', { path, edits: targets.map(oldText => ({ oldText, newText: 'x' })) }), error)
    assert.equal(await readFile(file, 'utf8'), original)
  }
})
