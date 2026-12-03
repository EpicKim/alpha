import assert from 'node:assert/strict'
import test from 'node:test'
import { execFileSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { gitSnapshot } from './git-changes'
import { commitTurnText } from '../src/git-action-flow'
import { readCommitOption, saveCommitOption } from '../src/commit-preference'
import { refreshPreferences } from '../src/client-preferences'

test('commit turn sends the command selected by the push preference', () => {
  assert.equal(commitTurnText(false), '提交')
  assert.equal(commitTurnText(true), '提交并且push')
})

test('commit turn preflight rejects stale branch, scope and in-progress operations', async t => {
  const workspacePath = await mkdtemp(join(tmpdir(), 'alpha-commit-review-'))
  t.after(() => rm(workspacePath, { recursive: true, force: true }))
  const git = (...args: string[]) => execFileSync('git', args, { cwd: workspacePath, encoding: 'utf8' })
  git('init', '-qb', 'main')
  git('-c', 'user.email=test@example.invalid', '-c', 'user.name=Test', '-c', 'commit.gpgSign=false', 'commit', '--allow-empty', '-qm', 'base')
  await writeFile(join(workspacePath, 'one'), '1')
  const state = await gitSnapshot({ workspacePath, panel: true })
  const review = { workspacePath, action: 'reviewCommit', branch: state.branch, scope: state.entries }
  assert.deepEqual((await gitSnapshot(review)).entries, state.entries)
  await assert.rejects(gitSnapshot({ ...review, branch: 'old' }), /分支已变化/)
  await writeFile(join(workspacePath, '.git', 'CHERRY_PICK_HEAD'), git('rev-parse', 'HEAD'))
  await assert.rejects(gitSnapshot(review), /拣选操作/)
  await writeFile(join(workspacePath, 'two'), '2')
  await assert.rejects(gitSnapshot(review), /范围已变化/)
})

test('commit preferences round trip independently', async t => {
  const values: Record<string, string> = { 'alpha.manager.autoGenerateCommitMessage': 'false' }
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, '/api/client-preferences')
    if (init.body) Object.assign(values, JSON.parse(String(init.body)).values)
    return Response.json(values)
  })
  await refreshPreferences()
  assert.equal(readCommitOption('autoCommitAfterGenerate'), false)
  assert.equal(readCommitOption('autoPushAfterCommit'), false)
  for (const commit of [true, false]) for (const push of [true, false]) {
    await saveCommitOption('autoCommitAfterGenerate', commit)
    await saveCommitOption('autoPushAfterCommit', push)
    assert.equal(readCommitOption('autoCommitAfterGenerate'), commit)
    assert.equal(readCommitOption('autoPushAfterCommit'), push)
    assert.equal(readCommitOption('autoGenerateCommitMessage'), false)
  }
})
