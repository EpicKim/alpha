import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import type { Workflow } from '../shared/types'
import { HttpError } from './http'
import { Manager } from './manager'
import { TestRunner as Runner } from './runner-fixture'
import { Store } from './store'

test('deleting a same-named workflow preserves the other ID, chat run and files across reopen', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'alpha-deletion-'))
  const example: Workflow = {
    id: 'example', name: '整理资料', description: '', updatedAt: '', edges: [],
    subagents: [{ id: 'write', agentAlias: '输出', agent: 'pi', prompt: '整理资料', position: { x: 0, y: 0 } }],
  }
  const store = new Store(directory, [example])
  const otherWindow = new Store(directory, [example])
  const runner = new Runner(store, async ({ cwd }) => {
    writeFileSync(join(cwd, 'result.txt'), 'saved artifact')
    return 'saved output'
  })
  const manager = new Manager(store, runner,
    async ({ workflows, messages }) => ({
      kind: 'reuse', workflow: workflows![0], input: messages.at(-1)!.text, text: '开始整理',
    }),
    async () => ({ agents: [], sources: [], selectedSource: null }))
  t.after(() => {
    manager.shutdown()
    runner.cancelAll()
    otherWindow.close()
    store.close()
    rmSync(directory, { recursive: true, force: true })
  })

  const target = store.create({ ...example, id: 'copy' })
  manager.send('chat', 'first', '开始', undefined, target.id)
  for (let i = 0; i < 100 && !store.runs()[0]?.finishedAt; i++) await wait(10)
  const runId = manager.get('chat').messages.at(-1)!.runId!
  assert.equal(store.run(runId).status, 'succeeded')

  otherWindow.delete(target.id)
  assert.deepEqual(store.workflows().map(flow => flow.id), [example.id])
  const notFound = (err: unknown) => err instanceof HttpError && err.status === 404
  assert.throws(() => store.delete(target.id), notFound)
  assert.throws(() => manager.send('chat', 'again', '再次运行', undefined, target.id), notFound)
  assert.deepEqual(store.runs().map(run => run.id), [runId])

  store.delete(example.id)
  const reopened = new Store(directory, [example])
  try {
    assert.deepEqual(reopened.workflows(), [])
    const linkedRunId = reopened.chat('chat')!.messages.at(-1)!.runId!
    const history = reopened.run(linkedRunId)
    assert.equal(history.id, runId)
    assert.equal(history.subagents[0].output, 'saved output')
    assert.equal(readFileSync(join(history.directory!, 'result.txt'), 'utf8'), 'saved artifact')
  } finally {
    reopened.close()
  }
})
