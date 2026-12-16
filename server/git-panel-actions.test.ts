import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { commitScope } from '../shared/git-changes'
import { gitSnapshot } from './git-changes'

test('scoped staged versions, first push, external commits and rejected push', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'alpha-panel-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const cwd = join(dir, 'local'), remote = join(dir, 'remote.git'), other = join(dir, 'other')
  const workspacePath = join(cwd, 'sub')
  await mkdir(workspacePath, { recursive: true })
  const git = (at: string, ...args: string[]) => execFileSync('git', args, { cwd: at, encoding: 'utf8' }).trim()
  const identity = (at: string) => {
    git(at, 'config', 'user.name', 'Fixture'); git(at, 'config', 'user.email', 'fixture@example.invalid'); git(at, 'config', 'commit.gpgSign', 'false')
  }
  git(cwd, 'init', '-qb', 'main'); identity(cwd)
  git(dir, 'init', '--bare', '-qb', 'main', remote)
  const read = () => gitSnapshot({ workspacePath, panel: true })
  async function act(action: 'commit' | 'push') {
    const state = await read()
    return gitSnapshot({ workspacePath, action, branch: state.branch, ahead: state.ahead, scope: commitScope(state.entries), message: '测试提交' })
  }
  const file = join(workspacePath, '[demo].txt')
  await writeFile(file, 'A\n'); await writeFile(join(cwd, 'outside'), 'outside\n')
  git(cwd, 'add', '.')
  await writeFile(file, 'B\n')
  const first = await act('commit')
  assert.equal(first.ahead, 1); assert.equal(first.entries[0].group, 'unstaged')
  assert.equal(git(cwd, 'show', 'HEAD:sub/[demo].txt'), 'A')
  assert.equal(git(cwd, 'ls-tree', '--name-only', 'HEAD'), 'sub')
  assert.equal(git(cwd, 'diff', '--cached', '--name-only'), 'outside')
  await assert.rejects(act('push'), /远端/)
  assert.equal((await read()).ahead, 1)
  git(cwd, 'remote', 'add', 'origin', remote)
  const pushed = await act('push')
  assert.equal(pushed.ahead, 0); assert.equal(pushed.entries.length, 1)
  await writeFile(join(workspacePath, 'new'), 'new\n')
  await act('commit'); assert.equal(git(cwd, 'diff', '--cached', '--name-only'), 'outside')
  git(cwd, 'commit', '-qm', 'external')
  assert.equal((await read()).ahead, 2)
  git(dir, 'clone', '-q', remote, other); identity(other)
  git(other, 'commit', '-q', '--allow-empty', '-m', 'diverge'); git(other, 'push', '-q')
  await assert.rejects(act('push'), /rejected/i)
  assert.equal((await read()).ahead, 2)
  git(cwd, 'pull', '--rebase', 'origin', 'main'); await act('push')
  const final = await read(); assert.equal(final.ahead, 0); assert.deepEqual(final.entries, [])
  assert.equal(git(remote, 'rev-parse', 'main'), git(cwd, 'rev-parse', 'HEAD'))

  git(other, 'pull', '-q', '--ff-only')
  for (const message of ['upstream one', 'upstream two']) git(other, 'commit', '-q', '--allow-empty', '-m', message)
  git(other, 'push', '-q')
  await gitSnapshot({ workspacePath, panel: true, checkRemote: true })
  for (let i = 0; i < 50 && !(await read()).behind; i++) await new Promise(resolve => setTimeout(resolve, 50))
  const pullTarget = git(other, 'rev-parse', 'HEAD')
  assert.deepEqual(await read(), { entries: [], branch: 'main', ahead: 0, behind: 2, pullTarget })
  const pull = { workspacePath, action: 'pull', branch: 'main', behind: 2, pullTarget }
  await assert.rejects(gitSnapshot({ ...pull, behind: 1 }), /待拉取数量/)
  const original = git(cwd, 'rev-parse', 'HEAD')
  git(other, 'commit', '--amend', '--allow-empty', '-qm', 'replaced upstream')
  git(other, 'push', '-q', '--force-with-lease')
  await assert.rejects(gitSnapshot(pull), /待拉取提交已变化/)
  assert.equal(git(cwd, 'rev-parse', 'HEAD'), original)
  const replacement = git(other, 'rev-parse', 'HEAD')
  const outside = join(cwd, 'untracked-outside')
  await writeFile(outside, 'local')
  await assert.rejects(gitSnapshot({ ...pull, pullTarget: replacement }), /未提交的改动/)
  assert.equal(git(cwd, 'rev-parse', 'HEAD'), original)
  await rm(outside)
  await gitSnapshot({ ...pull, pullTarget: replacement })
  assert.equal(git(cwd, 'rev-parse', 'HEAD'), replacement)
  assert.deepEqual(await read(), { entries: [], branch: 'main', ahead: 0, behind: 0 })
})
