import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { unzipSync } from 'fflate'
import { zipFolder } from '../src/zip-folder'
import { attachmentBlocks, recentAttachments, saveAttachments } from './chat-attachments'
import { workspaceTools } from './agents-tools'
import { withFileAccess } from './file-access'
import { Manager } from './manager'
import { managerTurnChoice } from './manager-models'
import { TestRunner as Runner } from './runner-fixture'
import { Store } from './store'
import { executeAgent, executeManagerTask } from './agents'
import { Inbox, liveManager } from './live-agent'

const data = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jxZkAAAAASUVORK5CYII='
const image = { name: '屏幕截图.png', type: 'image/png', data }
const text = { name: 'notes.txt', type: 'text/plain', data: Buffer.from('附件里的单词：珊瑚').toString('base64') }

function directory(name: string, ...pages: FileSystemEntry[][]) {
  return {
    name, isDirectory: true,
    createReader() {
      let index = 0
      return { readEntries(done: FileSystemEntriesCallback) { done(pages[index++] ?? []) } }
    },
  } as FileSystemDirectoryEntry
}

test('a dropped directory becomes one ZIP with every page, nested files and empty folders', async () => {
  const file = (name: string) => ({ name, file(done: FileCallback) { done(new File([name], name)) } }) as FileSystemFileEntry
  const firstPage = Array.from({ length: 100 }, (_, index) => file(`${index}.log`))
  const folder = directory('213092', firstPage, [directory('日志', [file('尾页.txt')]), directory('empty')])
  const zip = await zipFolder(folder)
  assert.equal(zip.name, '213092.zip')
  const entries = unzipSync(new Uint8Array(await zip.arrayBuffer()))
  assert.equal(Object.keys(entries).length, 104)
  for (const entry of firstPage) assert.equal(new TextDecoder().decode(entries['213092/' + entry.name]), entry.name)
  assert.equal(new TextDecoder().decode(entries['213092/日志/尾页.txt']), '尾页.txt')
  assert.equal(entries['213092/empty/'].length, 0)
})

test('an unreadable file fails the whole directory attachment', async () => {
  const failed = { name: 'locked', file(_: FileCallback, fail: ErrorCallback) { fail(new DOMException()) } } as FileSystemFileEntry
  await assert.rejects(zipFolder(directory('logs', [directory('ok')], [failed])), /logs/)
})

test('a stalled directory reader times out and releases the pending upload', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const folder = directory('stalled')
  folder.createReader = () => ({ readEntries() {} })
  const result = assert.rejects(zipFolder(folder), /stalled.*(?:超时|timed out)/)
  t.mock.timers.tick(30_000)
  await result
})

test('long folder names fit the attachment limit without changing the archived directory', async () => {
  const name = 'a'.repeat(195) + '📁logs'
  const zip = await zipFolder(directory(name))
  assert.equal(zip.name, 'a'.repeat(195) + '.zip')
  assert.deepEqual(Object.keys(unzipSync(new Uint8Array(await zip.arrayBuffer()))), [name + '/'])
})

test('validates attachments and retains only scoped references in messages across reopen', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'alpha-attachments-'))

  let store = new Store(directory, [])
  t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }) })
  const save = (value: unknown) => store.transaction(() => saveAttachments(value, store, []))
  for (const bad of [{ ...image, data: '??' }, { ...image, name: '../pic' }, { ...text, type: null }]) {
    assert.throws(() => save([bad]))
  }
  assert.throws(() => save(Array(5).fill(text)), /最多/)
  const refs = save([image, text])!
  const message = { id: 'one', role: 'user' as const, text: '查看', createdAt: '', attachments: refs }
  store.saveChat({ id: 'chat', title: '附件', status: 'ready', updatedAt: '', messages: [message] })
  store.close()
  store = new Store(directory, [])
  const saved = store.chat('chat')!
  assert.deepEqual(saved.messages[0].attachments, refs)
  assert.doesNotMatch(JSON.stringify(saved), /iVBORw0/)
  assert.deepEqual(saveAttachments(refs, store, saved.messages), refs)
  assert.throws(() => saveAttachments(refs, store, []), /当前对话/)
  const blocks = attachmentBlocks(store, refs)
  const textPath = store.attachmentPath(refs[1].id)
  assert.deepEqual(blocks, refs.map(ref => ({
    type: 'text', text: JSON.stringify({ fileAttachment: ref.name, path: store.attachmentPath(ref.id) }),
  })))
  const gif = { name: '动画.gif', type: 'image/gif', data: 'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7' }
  const gifRefs = save([gif])!
  assert.equal(gifRefs[0].type, 'image/gif')
  assert.equal(save([{ ...gif, data: text.data }])![0].type, 'application/octet-stream')
  const inbox = new Inbox()
  inbox.send('补充', undefined, blocks)
  assert.deepEqual(inbox.takeWaiting()[0].content, [{ type: 'text', text: '补充' }, ...blocks])

  const workspace = join(directory, 'workspace')
  await mkdir(workspace)
  const read = workspaceTools(workspace).find(tool => tool.name === 'read')!
  const readResult = await withFileAccess('chat', 'read-attachment', () =>
    read.execute('read', { path: textPath }, new AbortController().signal), () => 'ask')
  assert.match(JSON.stringify(readResult.content), /珊瑚/)
})

test('arbitrary files keep their original bytes and reach the model as file references', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'alpha-file-attachments-'))
  const store = new Store(directory, [])
  t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }) })
  const files = [
    { name: '文档.pdf', type: 'application/pdf', data: Buffer.from('%PDF-1.7').toString('base64') },
    { name: 'archive.zip', type: 'application/zip', data: 'UEsDBAAA' },
    { name: 'no-extension', type: '', data: 'AP8=' },
    { name: 'legacy.txt', type: 'text/plain', data: '//8=' },
  ]
  const refs = saveAttachments(files, store, [])!
  const blocks = attachmentBlocks(store, refs)
  assert.equal(blocks.length, files.length)
  for (const [index, ref] of refs.entries()) {
    assert.equal(ref.type, 'application/octet-stream')
    assert.equal(store.attachment(ref.id).toString('base64'), files[index].data)
    assert.deepEqual(blocks[index], { type: 'text', text: JSON.stringify({ fileAttachment: files[index].name, path: store.attachmentPath(ref.id) }) })
  }
  const [empty] = saveAttachments([{ name: 'empty', type: '', data: '' }], store, [])!
  assert.equal(store.attachment(empty.id).length, 0)
})

test('text previews respect declared text and structured text MIME types', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'alpha-text-attachments-'))
  const store = new Store(directory, [])
  t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }) })
  const files = [
    { name: 'notes.txt', type: 'text/plain', content: 'GIF89a is a GIF header.' },
    { name: 'notebook.ipynb', type: 'application/x-ipynb+json; charset=utf-8', content: '{"cells":[]}' },
    { name: 'manifest', type: 'application/xml', content: '<manifest />' },
  ]
  const refs = saveAttachments(files.map(({ name, type, content }) => ({ name, type, data: Buffer.from(content).toString('base64') })), store, [])!
  assert.deepEqual(refs.map(ref => ref.type), files.map(() => 'text/plain'))
})

test('large attachments survive upload, reuse and local file storage', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'alpha-large-attachment-'))
  const store = new Store(directory, [])
  t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }) })
  const content = 'a'.repeat(4 * 1024 * 1024)
  const refs = saveAttachments([{ ...text, data: Buffer.from(content).toString('base64') }], store, [])!
  const messages = [{ role: 'user' as const, id: 'large', text: '', createdAt: '', attachments: refs }]
  assert.equal(refs[0].size, content.length)
  assert.deepEqual(saveAttachments(refs, store, messages), refs)
  const blocks = attachmentBlocks(store, recentAttachments(messages))
  assert.deepEqual(blocks, [{ type: 'text', text: JSON.stringify({ fileAttachment: text.name, path: store.attachmentPath(refs[0].id) }) }])
  assert.equal(store.attachment(refs[0].id).toString(), content)
})

test('migrates legacy database attachment bytes to files', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'alpha-legacy-attachment-'))
  let store = new Store(directory, [])
  store.close()
  const id = 'a'.repeat(64)
  const bytes = Buffer.from('旧附件内容')
  const db = new DatabaseSync(join(directory, 'chats.sqlite'))
  db.exec('CREATE TABLE chat_attachments (id TEXT PRIMARY KEY, bytes BLOB NOT NULL)')
  db.prepare('INSERT INTO chat_attachments (id, bytes) VALUES (?, ?)').run(id, bytes)
  db.close()

  store = new Store(directory, [])
  t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }) })
  assert.deepEqual(store.attachment(id), bytes)
  assert.equal(await realpath(store.attachmentPath(id)), join(await realpath(join(directory, 'attachments')), id))
})

test('normal alpha answers or uses tools in one Pi session, and selected workflows receive the same attachments', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'alpha-attachment-wire-'))
  const original = process.env.ALPHA_DATA_DIR
  process.env.ALPHA_DATA_DIR = directory

  const replies: (string | { name: string; args: object })[] = []
  const requests: string[] = []
  const summaryRequests: string[] = []
  let onRequest: (() => void) | undefined
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    requests.push(body)
    onRequest?.()
    const summarizing = body.includes('你负责为后续轮次整理历史对话')
    if (summarizing) summaryRequests.push(body)
    const reply = summarizing ? '已查看资料。' : replies.shift()
    if (reply === undefined) { res.writeHead(400); res.end('Unexpected model request'); return }
    const call = typeof reply === 'object'
    const delta = call ? { tool_calls: [{ index: 0, id: 'call-' + requests.length, type: 'function', function: { name: reply.name, arguments: JSON.stringify(reply.args) } }] } : { content: reply }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end('data: ' + JSON.stringify({ id: 'response', object: 'chat.completion.chunk', model: 'fixture', choices: [
      { index: 0, delta: { role: 'assistant', ...delta }, finish_reason: call ? 'tool_calls' : 'stop' },
    ] }) + '\n\ndata: [DONE]\n\n')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  await writeFile(join(directory, 'pi.json'), JSON.stringify({ version: 2, defaultSource: 'codex', configs: [{
    version: 1, source: 'codex', importedModels: [
      { id: 'fixture', efforts: [], input: ['text', 'image'] },
      { id: 'other-fixture', efforts: [], input: ['text'] },
    ],
    key: 'local-test', thinkingLevel: 'off',
    model: { id: 'fixture', name: 'fixture', api: 'openai-completions', provider: 'openai', baseUrl: 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/v1',
      reasoning: false, input: ['text'], contextWindow: 128000, maxTokens: 4096, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
  }] }))
  const store = new Store(directory, [])
  const runner = new Runner(store, executeAgent)
  const manager = new Manager(store, runner)
  t.after(async () => {
    await manager.shutdown()
    runner.cancelAll()
    store.close()
    if (original === undefined) delete process.env.ALPHA_DATA_DIR
    else process.env.ALPHA_DATA_DIR = original
    await rm(directory, { recursive: true, force: true })
  })
  const ready = async (service = manager, id = 'chat') => {
    for (let i = 0; i < 200 && service.get(id).status === 'pending'; i++) await delay(20)
    const chat = service.get(id)
    assert.equal(chat.status, 'ready', chat.error)
    return chat
  }
  const workspace = join(directory, 'workspace')
  await mkdir(workspace)
  await writeFile(join(directory, 'AGENTS.md'), 'Inherited rule from the workspace parent.')
  await writeFile(join(workspace, 'AGENTS.override.md'), 'Local rule for the active workspace.')
  await writeFile(join(workspace, 'AGENTS.md'), 'Shadowed local rule.')
  replies.push('附件里写的是珊瑚。')
  manager.send('chat', 'one', '', workspace, undefined, true, false, [image, text])
  const first = await ready()
  assert.equal(first.messages.at(-1)?.text, '附件里写的是珊瑚。')
  const firstAttachment = first.messages.find(message => message.id === 'one')!.attachments!
  const textAttachmentPath = store.attachmentPath(firstAttachment.find(item => item.type === 'text/plain')!.id)
  assert.equal(requests.length, 1)
  assert.doesNotMatch(requests[0], /只返回一个 JSON/)
  assert.ok(JSON.parse(requests[0]).tools.some((tool: { function: { name: string } }) => tool.function.name === 'edit'))

  await writeFile(join(workspace, 'answer.txt'), '来自工具的答案')
  replies.push({ name: 'read', args: { path: 'answer.txt' } }, '读到了文件。')
  manager.send('chat', 'two', '再读一下 answer.txt', workspace, undefined, true)
  assert.equal((await ready()).messages.at(-1)?.text, '读到了文件。')
  assert.equal(requests.length, 3)
  const initialMessages = JSON.parse(requests[0]).messages
  assert.deepEqual(JSON.parse(requests[1]).messages.slice(0, initialMessages.length), initialMessages)
  const afterRead = JSON.parse(requests[2]).messages
  assert.match(requests[1], /附件里写的是珊瑚/)
  assert.equal(afterRead.at(-2).tool_calls[0].function.name, 'read')
  assert.equal(afterRead.at(-1).tool_call_id, afterRead.at(-2).tool_calls[0].id)
  assert.match(afterRead.at(-1).content, /来自工具的答案/)

  replies.push({ name: 'create_workflow', args: { workflow: {
    action: 'save_and_run', text: '执行流程', name: '读图流程', description: '读取材料', input: '解读图文附件',
    subagents: [{ agent: 'pi', agentAlias: '读图员', model: 'fixture', reasoningEffort: 'low', prompt: '查看附件' }], edges: [],
  } } }, '工作流执行完成')
  manager.send('chat', 'create', '请创建工作流检查刚才的附件', workspace, undefined, true)
  const created = (await ready()).messages.at(-1)!
  const runId = created.runId
  assert.ok(runId)
  for (let i = 0; i < 200 && !runner.snapshot(runId).finishedAt; i++) await delay(20)
  assert.equal(runner.snapshot(runId).status, 'succeeded', runner.snapshot(runId).subagents[0].error)
  assert.equal(created.workflowSave, 'saved')
  assert.equal(store.workflow(created.workflowId!).workspacePath, await realpath(workspace))
  assert.equal(requests.length, 5)
  assert.deepEqual(JSON.parse(requests[3]).messages.slice(0, afterRead.length), afterRead)
  const replay = JSON.parse(requests[3]).messages.filter((message: { role: string }) => message.role === 'tool')
  assert.equal(replay.filter((item: { tool_call_id: string }) => item.tool_call_id === afterRead.at(-1).tool_call_id).length, 1)
  assert.match(JSON.stringify(replay), /来自工具的答案/)

  manager.decideWorkflowSave('chat', runId, true)
  replies.push(JSON.stringify({ kind: 'reuse', workflowId: created.workflowId, text: '调用所选流程' }), '所选工作流执行完成')
  manager.send('chat', 'selected', '再运行一次', workspace, created.workflowId!)
  const selected = (await ready()).messages.at(-1)!
  assert.equal(selected.workflowId, created.workflowId)
  assert.notEqual(selected.runId, runId)
  for (let i = 0; i < 200 && !runner.snapshot(selected.runId!).finishedAt; i++) await delay(20)
  assert.equal(runner.snapshot(selected.runId!).subagents[0].output, '所选工作流执行完成')
  assert.match(requests[5], /只返回一个 JSON/)
  assert.equal(requests.length, 7)
  for (const index of [0, 5, 6]) {
    const context = JSON.parse(requests[index]).messages.filter((m: { role: string }) => ['system', 'developer'].includes(m.role))
    assert.match(JSON.stringify(context), /Inherited rule from the workspace parent\.[\s\S]*Local rule for the active workspace\./)
    assert.doesNotMatch(JSON.stringify(context), /Shadowed local rule/)
  }
  assert.ok(!requests[5].includes('来自工具的答案'), 'the workflow planner receives chat history through its own routing path')
  const quotedPaths = firstAttachment.map(ref => JSON.stringify(JSON.stringify(store.attachmentPath(ref.id))).slice(1, -1))
  for (const body of requests) {
    assert.ok(!body.includes(data), 'uploaded image bytes should stay on disk')
    for (const path of quotedPaths) assert.ok(body.includes(path), 'request should reference each local attachment')
  }

  // A fact found only in a tool response must survive a real summary checkpoint, without
  // copying the private result into the public summary or sending it to the summary model.
  const longChat = manager.get('chat')
  for (let i = 0; i < 32; i++) longChat.messages.push({
    id: 'padding-' + i, role: i % 2 ? 'assistant' : 'user', text: '后续对话'.repeat(500), createdAt: new Date().toISOString(),
  })
  store.saveChat(longChat)
  replies.push('已从历史结果核对。')
  manager.send('chat', 'after-summary', '之前读到的是什么？', workspace, undefined, true)
  const compacted = await ready()
  assert.ok(compacted.memory)
  assert.ok(summaryRequests.length > 0)
  assert.ok(!JSON.stringify(compacted.memory).includes('来自工具的答案'))
  assert.ok(summaryRequests.every(body => !body.includes('来自工具的答案')))
  assert.match(requests.at(-1)!, /来自工具的答案/)

  const summarizedInput = JSON.parse(requests.at(-1)!).messages
  const reopened = new Store(directory, [])
  const reopenedRunner = new Runner(reopened, executeAgent)
  const restored = new Manager(reopened, reopenedRunner)
  try {
    const summaryCount = summaryRequests.length
    replies.push('继续查证。')
    restored.send('chat', 'restored', '继续查证', workspace, undefined, true)
    await ready(restored)
    const messages = JSON.parse(requests.at(-1)!).messages
    // The linked run list changes after reopen. Only the current input should differ.
    for (const [index, item] of summarizedInput.slice(0, -1).entries()) assert.deepEqual(messages[index], item)
    const evidence = messages.filter((message: { role: string; tool_call_id?: string }) =>
      message.role === 'tool' && message.tool_call_id === afterRead.at(-1).tool_call_id)
    assert.equal(evidence.length, 1)
    assert.match(evidence[0].content, /来自工具的答案/)
    assert.equal(summaryRequests.length, summaryCount)
    replies.push('已切换。')
    managerTurnChoice.run({ agent: 'pi', source: 'codex', model: 'other-fixture' },
      () => restored.send('chat', 'switched', '查看历史', workspace, undefined, true))
    await ready(restored)
    assert.equal(JSON.parse(requests.at(-1)!).model, 'other-fixture')
    assert.ok(!requests.at(-1)!.includes('来自工具的答案'))
  } finally { await restored.shutdown(); reopenedRunner.cancelAll(); reopened.close() }

  // A fresh workspace on the same chat must not forward the previous workspace's binary attachments.
  manager.setWorkspace('chat', directory)
  replies.push('新工作区')
  manager.send('chat', 'three', '查看新工作区', directory, undefined, true)
  await ready()
  assert.ok(!requests.at(-1)!.includes(data))
  for (const path of quotedPaths) assert.ok(!requests.at(-1)!.includes(path))
  assert.ok(!requests.at(-1)!.includes('来自工具的答案'))

  // Exercise attachment-only steering through the chat entry point on a text-only model.
  const apk = { name: 'release.apk', type: 'application/vnd.android.package-archive', data: 'UEsDBABhcGstZml4dHVyZQ==' }
  const beforeSteering = requests.length
  onRequest = () => {
    onRequest = undefined
    manager.send('file-steering', 'files', '', workspace, undefined, true, false, [apk, image])
  }
  replies.push('处理中', '收到文件路径')
  managerTurnChoice.run({ agent: 'pi', source: 'codex', model: 'other-fixture' }, () =>
    manager.send('file-steering', 'start', '开始处理', workspace, undefined, true))
  const steered = await ready(manager, 'file-steering')
  assert.equal(steered.messages.at(-1)?.text, '收到文件路径')
  assert.equal(requests.length, beforeSteering + 2)
  const wire = JSON.parse(requests.at(-1)!)
  assert.equal(wire.model, 'other-fixture')
  const message = wire.messages.findLast((item: { role: string }) => item.role === 'user')
  const files = steered.messages.find(item => item.id === 'files')!
  assert.deepEqual(files.attachments!.map(ref => ref.name), [apk.name, image.name])
  assert.deepEqual(message.content, [
    { type: 'text', text: files.text },
    ...files.attachments!.map(ref => ({ type: 'text', text: JSON.stringify({ fileAttachment: ref.name, path: store.attachmentPath(ref.id) }) })),
  ])
  assert.ok(!requests.at(-1)!.includes(apk.data) && !requests.at(-1)!.includes(image.data))

  // A legacy model snapshot declares text input only. A screenshot arriving after its first step
  // must be treated like a screenshot supplied at the start, also when browser tools are absent.
  const inbox = new Inbox()
  onRequest = () => {
    onRequest = undefined
    inbox.send('补充一张图', undefined, [{ type: 'image', mimeType: image.type, data }])
  }
  replies.push('查看中', '收到补图')
  const reply = await liveManager.run({ inbox }, () => executeManagerTask('pi', '开始处理', directory,
    AbortSignal.timeout(5000), { chatId: 'steering', browserTools: [] }))
  assert.match(reply, /收到补图/)
  assert.ok(!requests.at(-2)!.includes(data))
  assert.ok(requests.at(-1)!.includes('data:image/png;base64,' + data))

  // Edit after a tool result has reached the provider, while the superseded request is in flight.
  replies.push('保留的回复')
  manager.send('edit-wire', 'keep', '保留的要求', workspace, undefined, true)
  await ready(manager, 'edit-wire')
  replies.push({ name: 'read', args: { path: 'answer.txt' } }, '过时的回复', '按新要求回答')
  onRequest = () => {
    if (!requests.at(-1)!.includes('来自工具的答案')) return
    onRequest = undefined
    manager.edit('edit-wire', 'old', 'replacement', '替换后的要求')
  }
  manager.send('edit-wire', 'old', '已删除的要求', workspace, undefined, true)
  const edited = await ready(manager, 'edit-wire')
  assert.equal(edited.messages.at(-1)?.text, '按新要求回答')
  const revised = requests.at(-1)!
  assert.match(revised, /保留的要求/)
  assert.match(revised, /替换后的要求/)
  assert.doesNotMatch(revised, /已删除的要求|来自工具的答案|过时的回复/)
  replies.push('后续回复')
  manager.send('edit-wire', 'followup', '接着说', workspace, undefined, true)
  await ready(manager, 'edit-wire')
  assert.match(requests.at(-1)!, /按新要求回答/)
  assert.doesNotMatch(requests.at(-1)!, /已删除的要求|来自工具的答案|过时的回复/)

  // A chat without a selected workspace gets Alpha's private workspace and can
  // still read a text attachment from its stored local path.
  replies.push({ name: 'read', args: { path: textAttachmentPath } }, '无工作区读取成功')
  manager.send('no-workspace', 'attachment', '', undefined, undefined, true, false, [text])
  await ready(manager, 'no-workspace')
  assert.match(requests.at(-1)!, /附件里的单词：珊瑚/)
})
