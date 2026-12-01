import assert from 'node:assert/strict'
import test from 'node:test'
import type { GitChange, GitSnapshot } from '../shared/git-changes'
import { runGitAction, type GitAction } from '../src/git-action-flow'
import { readCommitOption, saveCommitOption } from '../src/commit-preference'
import { refreshPreferences } from '../src/client-preferences'

const scope: GitChange[] = [{ group: 'staged', path: 'example.txt', status: 'M' }]
const input = { scope, branch: 'main', ahead: 0, message: '手写说明' }
function fixture(failure?: GitAction | 'blank') {
  const calls: GitAction[] = []
  const applied: GitAction[] = []
  return {
    calls, applied,
    async run(action: GitAction, autoCommit: boolean, autoPush: boolean) {
      await runGitAction(action, input, autoCommit, autoPush, async (stage, data): Promise<GitSnapshot> => {
        calls.push(stage)
        if (stage === failure) throw new Error('mock failure')
        if (stage === 'message') return { entries: scope, branch: 'main', ahead: 0, message: failure === 'blank' ? ' \n ' : '本次生成' }
        if (stage === 'commit') {
          assert.deepEqual(data.scope, scope)
          assert.equal(data.message, action === 'message' ? '本次生成' : '手写说明')
          return { entries: [], branch: 'main', ahead: 1 }
        }
        assert.equal(data.branch, 'main')
        assert.equal(data.ahead, 1)
        return { entries: [], branch: 'main', ahead: 0 }
      }, stage => { applied.push(stage) })
    },
  }
}

for (const autoCommit of [false, true]) {
  for (const autoPush of [false, true]) {
    test(`autoCommit=${autoCommit}, autoPush=${autoPush}`, async () => {
      const generated = fixture()
      await generated.run('message', autoCommit, autoPush)
      assert.deepEqual(generated.calls, autoCommit ? autoPush ? ['message', 'commit', 'push'] : ['message', 'commit'] : ['message'])
      const manual = fixture()
      await manual.run('commit', autoCommit, autoPush)
      assert.deepEqual(manual.calls, autoPush ? ['commit', 'push'] : ['commit'])
    })
  }
}

for (const [failure, error, calls, applied] of [
  ['message', /mock failure/, ['message'], []],
  ['blank', /说明为空/, ['message'], ['message']],
  ['commit', /提交失败：mock failure/, ['message', 'commit'], ['message']],
  ['push', /提交成功，但推送失败：mock failure/, ['message', 'commit', 'push'], ['message', 'commit']],
] as const) {
  test(`stop at ${failure}`, async () => {
    const mock = fixture(failure)
    await assert.rejects(mock.run('message', true, true), error)
    assert.deepEqual(mock.calls, calls)
    assert.deepEqual(mock.applied, applied)
  })
}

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
