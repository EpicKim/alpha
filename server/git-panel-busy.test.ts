import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { commitScope } from '../shared/git-changes'
import { gitSnapshot } from './git-changes'

test('commit and push reject duplicate writes and finish even after a client disconnects', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'git-panel-busy-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const cwd = join(dir, 'repo'), remote = join(dir, 'remote.git')
  const git = (at: string, ...args: string[]) => execFileSync('git', args, { cwd: at, encoding: 'utf8' }).trim()
  git(dir, 'init', '-qb', 'main', cwd)
  git(dir, 'init', '--bare', '-qb', 'main', remote)
  git(cwd, 'config', 'user.name', 'Test'); git(cwd, 'config', 'user.email', 'test@example.invalid')
  git(cwd, 'config', 'commit.gpgSign', 'false'); git(cwd, 'remote', 'add', 'origin', remote)
  git(cwd, 'commit', '--allow-empty', '-qm', 'base'); git(cwd, 'push', '-qu', 'origin', 'main')
  const base = git(cwd, 'rev-parse', 'HEAD')
  const read = () => gitSnapshot({ workspacePath: cwd, panel: true })
  const hook = (name: string) => join(cwd, '.git', 'hooks', name)
  async function complete(action: 'commit' | 'push', hookName: string) {
    const state = await read()
    const input = { workspacePath: cwd, action, branch: state.branch, ahead: state.ahead, scope: commitScope(state.entries), message: 'change' }
    const marker = join(cwd, '.git', 'running'), release = join(cwd, '.git', 'release')
    await writeFile(hook(hookName), '#!/bin/sh\ntouch .git/running\nwhile [ ! -f .git/release ]; do sleep 0.1; done\n', { mode: 0o755 })
    const client = new AbortController()
    const result = gitSnapshot(input, client.signal)
    try {
      for (let i = 0; i < 200 && !existsSync(marker); i++) await delay(50)
      assert.ok(existsSync(marker), 'Git entered the hook')
      client.abort()
      await assert.rejects(gitSnapshot({ ...input, action: 'cancel' }), /未知 Git 操作/)
      await assert.rejects(gitSnapshot(input), /进行中/)
    } finally {
      await writeFile(release, '')
      await result
      await Promise.all([rm(hook(hookName)), rm(marker), rm(release)])
    }
    return result
  }
  await writeFile(join(cwd, 'change.txt'), 'new\n')
  await writeFile(hook('pre-commit'), '#!/bin/sh\necho hook-rejected >&2\nexit 1\n', { mode: 0o755 })
  const state = await read()
  await assert.rejects(gitSnapshot({ workspacePath: cwd, action: 'commit', branch: state.branch, scope: state.entries, message: 'change' }), /hook-rejected/)
  assert.equal(git(cwd, 'rev-parse', 'HEAD'), base)
  assert.deepEqual((await read()).entries, state.entries)
  const committed = await complete('commit', 'pre-commit')
  assert.deepEqual(committed.entries, []); assert.equal(committed.ahead, 1)
  const pushed = await complete('push', 'pre-push')
  assert.equal(pushed.ahead, 0)
  assert.equal(git(remote, 'rev-parse', 'main'), git(cwd, 'rev-parse', 'HEAD'))
})
