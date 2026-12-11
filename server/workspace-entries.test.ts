import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { link, lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { listWorkspaceEntries } from './paths'
import { changeWorkspaceEntry } from './workspace-entries'

test('project directory lists one level, sorts folders first and confines nested reads to the workspace', async t => {
  const root = await mkdtemp(join(tmpdir(), 'alpha-directory-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const project = join(root, 'project')
  const folder = join(project, '目录')
  await mkdir(folder, { recursive: true })
  await mkdir(join(project, '.git'))
  await writeFile(join(project, '10.txt'), '')
  await writeFile(join(project, '2.txt'), '')
  await writeFile(join(folder, '.env.example'), '')
  await symlink(root, join(project, 'linked'), process.platform === 'win32' ? 'junction' : 'dir')
  assert.deepEqual(await listWorkspaceEntries(project), [
    { name: '目录', kind: 'folder' }, { name: '2.txt', kind: 'file' },
    { name: '10.txt', kind: 'file' }, { name: 'linked', kind: 'link' },
  ])
  assert.deepEqual(await listWorkspaceEntries(project, '目录'), [{ name: '.env.example', kind: 'file' }])
  for (const path of ['..', 'linked', root, '2.txt']) await assert.rejects(listWorkspaceEntries(project, path))
})

test('explorer creates nested entries, renames files and moves a populated folder', async t => {
  const root = await mkdtemp(join(tmpdir(), 'alpha-explorer-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const change = (action: string, path: string, target?: string) => changeWorkspaceEntry({ workspacePath: root, action, path, target })
  assert.deepEqual(change('createFolder', 'src/views'), { path: 'src/views' })
  assert.deepEqual(change('createFile', 'src/views/文档.md'), { path: 'src/views/文档.md' })
  await writeFile(join(root, 'src/views/文档.md'), '正文')
  change('move', 'src/views/文档.md', 'src/views/Readme.md')
  change('move', 'src/views/Readme.md', 'src/views/README.md')
  assert.deepEqual(await readdir(join(root, 'src/views')), ['README.md'])
  change('move', 'src/views', 'views')
  assert.equal(await readFile(join(root, 'views/README.md'), 'utf8'), '正文')
  assert.deepEqual(await readdir(join(root, 'src')), [])
  change('createFile', 'more/nested/file')
  assert.equal(await readFile(join(root, 'more/nested/file'), 'utf8'), '')
})

test('explorer deletes files and folders without following links outside the project', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'alpha-explorer-delete-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const root = join(directory, 'project')
  await mkdir(join(root, 'folder/nested'), { recursive: true })
  await writeFile(join(root, 'file.txt'), 'file')
  await writeFile(join(root, 'folder/nested/item.txt'), 'item')
  await writeFile(join(directory, 'outside.txt'), 'outside')
  await symlink(directory, join(root, 'external'), process.platform === 'win32' ? 'junction' : 'dir')
  const change = (path: string) => changeWorkspaceEntry({ workspacePath: root, action: 'delete', path })

  assert.deepEqual(change('file.txt'), { path: 'file.txt' })
  await assert.rejects(lstat(join(root, 'file.txt')), { code: 'ENOENT' })
  assert.deepEqual(change('folder'), { path: 'folder' })
  await assert.rejects(lstat(join(root, 'folder')), { code: 'ENOENT' })
  assert.equal(await readFile(join(directory, 'outside.txt'), 'utf8'), 'outside')
  assert.deepEqual(change('external'), { path: 'external' })
  assert.equal(await readFile(join(directory, 'outside.txt'), 'utf8'), 'outside')
  assert.throws(() => change('.git/config'))
})

test('explorer mutations preserve colliding entries and stay inside the project', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'alpha-explorer-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const root = join(directory, 'project')
  await mkdir(root)
  await writeFile(join(root, 'first'), 'one')
  await writeFile(join(root, 'second'), 'two')
  await link(join(root, 'first'), join(root, 'hardlink'))
  await symlink(directory, join(root, 'linked'), process.platform === 'win32' ? 'junction' : 'dir')
  const change = (action: string, path: string, target?: string) => changeWorkspaceEntry({ workspacePath: root, action, path, target })
  for (const name of ['first', 'second', 'hardlink', 'linked']) {
    assert.throws(() => change('createFile', name), /已存在/)
    assert.throws(() => change('createFolder', name), /已存在/)
    if (name !== 'first') assert.throws(() => change('move', 'first', name), /已存在/)
  }
  for (const name of ['', '.', '../escape', 'linked/escape', '.git/config', directory]) {
    assert.throws(() => change('createFile', name))
    assert.throws(() => change('move', 'first', name))
    assert.throws(() => change('move', name, 'escape'))
  }
  assert.equal(await readFile(join(root, 'first'), 'utf8'), 'one')
  assert.equal(await readFile(join(root, 'second'), 'utf8'), 'two')
  assert.deepEqual(await readdir(directory), ['project'])
  assert.throws(() => change('createFile', 'partial/' + 'x'.repeat(300)))
  await assert.rejects(lstat(join(root, 'partial')), { code: 'ENOENT' })
  change('createFolder', 'src/nested')
  assert.throws(() => change('move', 'src', 'src/nested/src'))
  assert.deepEqual(await readdir(join(root, 'src')), ['nested'])
  change('move', 'linked', 'renamed-link')
  assert.ok((await lstat(join(root, 'renamed-link'))).isSymbolicLink())
})

test('competing processes cannot replace each other’s destination during a move', async t => {
  const root = await mkdtemp(join(tmpdir(), 'alpha-explorer-race-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const files = Array.from({ length: 48 }, (_, i) => String(i))
  await Promise.all(files.map(name => writeFile(join(root, 'source-' + name), 'moved')))

  const script = `
    import { changeWorkspaceEntry } from ${JSON.stringify(new URL('./workspace-entries.ts', import.meta.url).href)}
    import { existsSync, writeFileSync } from 'node:fs'
    import { setTimeout } from 'node:timers/promises'
    const [root, action, count] = process.argv.slice(1)
    writeFileSync(root + '/ready-' + action, '')
    const peer = root + '/ready-' + (action === 'move' ? 'create' : 'move')
    while (!existsSync(peer)) await setTimeout(1)
    const wins = []
    for (let index = 0; index < Number(count); index++) {
      const i = action === 'move' ? index : Number(count) - index - 1
      try {
        if (action === 'move') changeWorkspaceEntry({ workspacePath: root, action, path: 'source-' + i, target: String(i) })
        else writeFileSync(root + '/' + i, 'created', { flag: 'wx' })
        wins.push(String(i))
      } catch (error) {
        if (error.status !== 409 && error.code !== 'EEXIST') throw error
      }
    }
    console.log(JSON.stringify(wins))
  `
  const [moved, created] = await Promise.all(['move', 'create'].map(async action => {
    const { stdout } = await promisify(execFile)(process.execPath,
      ['--import', 'tsx', '--input-type=module', '-e', script, root, action, String(files.length)], { timeout: 10000 })
    return new Set<string>(JSON.parse(stdout))
  }))
  for (const name of files) {
    assert.notEqual(moved.has(name), created.has(name), 'exactly one operation must succeed for ' + name)
    assert.equal(await readFile(join(root, name), 'utf8'), moved.has(name) ? 'moved' : 'created')
    if (created.has(name)) assert.equal(await readFile(join(root, 'source-' + name), 'utf8'), 'moved')
  }
})
