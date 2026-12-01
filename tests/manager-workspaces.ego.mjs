// After npm run build, import this scenario with ego-browser nodejs. It owns its
// 5566 server and restarts it against the same temporary SQLite database.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { base, click, send, waitForMessage } from './ego-ui.mjs'
import { verifyGitPanel } from './manager-git-panel.mjs'

const root = await realpath(await mkdtemp(join(tmpdir(), 'alpha-workspaces-ui-')))
const a = join(root, 'A'), b = join(root, 'B')
const namespace = 'workspace-test.' + crypto.randomUUID() + '.'
const model = 'workspace-' + crypto.randomUUID()
const provider = createServer(async (req, res) => {
  if (req.url !== '/v1/responses') { res.writeHead(404); return res.end() }
  for await (const _ of req) { /* consume the model request */ }
  const id = crypto.randomUUID()
  const item = { type: 'message', role: 'assistant', id: 'msg_' + id, content: [{ type: 'output_text', text: '已记录' }] }
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  for (const [type, data] of [['response.created', { response: { id } }], ['response.output_item.added', { item }], ['response.output_item.done', { item }], ['response.completed', { response: { id, status: 'completed' } }]]) {
    res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`)
  }
  res.end()
})
let app, task, page
async function start() {
  app = spawn(process.execPath, ['--import', 'tsx', 'server/index.ts'], {
    cwd: fileURLToPath(new URL('..', import.meta.url)), stdio: 'inherit',
    env: { ...process.env, PORT: '5566', ALPHA_DATA_DIR: root, PI_CODING_AGENT_DIR: root },
  })
  for (let i = 0; i < 150; i++) {
    assert.equal(app.exitCode, null, 'fixture stopped before startup')
    const catalog = await fetch(base + '/api/manager/models').then(r => r.json()).catch(() => null)
    if (catalog) { assert.equal(catalog.defaultModel, model, 'port 5566 belongs to another instance'); return }
    await delay(100)
  }
  throw new Error('fixture startup timed out')
}
async function stop() {
  if (app && app.exitCode === null && app.signalCode === null) { const done = once(app, 'exit'); app.kill(); await done }
  app = undefined
}
const button = name => 'loc=role:button[name="' + name + '"]'
const current = path => page.waitForFunction(title => document.querySelector('.workspace-choice[aria-pressed="true"]')?.title === title, path || '小A')
async function add(address, expected = address) {
  await click(page, button('添加工作区'))
  await page.waitForSelector('[aria-label="文件夹路径"]:enabled')
  await page.fill('[aria-label="文件夹路径"]', address)
  await click(page, '.directory-dialog .workspace-actions button.primary:enabled')
  await page.waitForFunction(() => !document.querySelector('.workspace-address'))
  await current(expected)
}
async function switchTo(path) {
  const found = await page.evaluate(value => {
    const row = [...document.querySelectorAll('.workspace-choice')].find(el => el.title === value)
    row?.click(); return !!row
  }, path || '小A')
  assert.ok(found, 'missing history path ' + path); await current(path)
}
async function checkHistory(paths) {
  const rows = await page.evaluate(() => [...document.querySelectorAll('.workspace-choice')].map(el => el.title))
  assert.deepEqual(rows, ['小A', ...paths])
}
async function openChatHistory() {
  await page.waitForSelector('.mgr-chat-history > button')
  if (await page.evaluate(() => !!document.querySelector('.mgr-chat-history > button[aria-expanded="false"]'))) {
    await click(page, '.mgr-chat-history > button')
  }
  await page.waitForSelector('.mgr-chat-history[data-expanded="true"]')
}
async function selected() {
  await openChatHistory()
  await page.waitForSelector('.mgr-chat-list button[aria-current="true"]')
  return page.evaluate(() => document.querySelector('.mgr-chat-list button[aria-current="true"]').value)
}
async function selectChat(id) {
  await openChatHistory()
  await click(page, `.mgr-chat-list button[value="${id}"]`)
}
async function checkChat(id, texts, ids) {
  await openChatHistory()
  await page.waitForFunction(({ id, texts, ids }) => {
    const current = document.querySelector('.mgr-chat-list button[aria-current="true"]')
    const chats = [...document.querySelectorAll('.mgr-chat-list button')].map(button => button.value)
    const users = [...document.querySelectorAll('[role=log] .mgr-user-row > p')].map(p => p.textContent)
    return current?.value === id && JSON.stringify(users) === JSON.stringify(texts) &&
      JSON.stringify(chats.sort()) === JSON.stringify([...ids].sort())
  }, { id, texts, ids }, { timeout: 15000 })
}
try {
  await mkdir(a); await mkdir(b); await writeFile(join(a, 'keep.txt'), 'kept')
  provider.listen(0, '127.0.0.1'); await once(provider, 'listening')
  await writeFile(join(root, 'pi.json'), JSON.stringify({ version: 2, defaultSource: 'codex', configs: [{ version: 1, source: 'codex', importedModels: [], key: 'fixture', thinkingLevel: 'off', model: { id: model, name: model, api: 'openai-responses', provider: 'openai', baseUrl: `http://127.0.0.1:${provider.address().port}/v1`, reasoning: false, input: ['text'], contextWindow: 128000, maxTokens: 4096, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } } }] }))
  await start()
  const prefResponse = await fetch(base + '/api/client-preferences', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ values: { 'alpha.manager.autoGenerateCommitMessage': 'false' } }),
  })
  assert.equal(prefResponse.status, 200, 'fixture could not save Git preferences')
  const initialPreferences = await prefResponse.json()
  for (const importOnly of [true, false]) {
    const legacy = await fetch(base + '/api/client-preferences', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ values: { 'alpha.user-avatar': 'legacy' }, importOnly }),
    })
    assert.equal(legacy.status, 400)
  }
  assert.deepEqual(await (await fetch(base + '/api/client-preferences')).json(), initialPreferences)
  task = await taskSpace('alpha workspace history ' + crypto.randomUUID()); page = task.page('p1')
  await page.cdp('Page.addScriptToEvaluateOnNewDocument', { source: `if (location.origin === ${JSON.stringify(base)}) {
    const prefix = ${JSON.stringify(namespace)};
    for (const name of ['localStorage', 'sessionStorage']) {
      const storage = window[name];
      Object.defineProperty(window, name, { value: {
        getItem: key => storage.getItem(prefix + key), setItem: (key, value) => storage.setItem(prefix + key, value), removeItem: key => storage.removeItem(prefix + key),
        clear: () => Object.keys(storage).filter(key => key.startsWith(prefix)).forEach(key => storage.removeItem(key))
      }});
    }
    const original = window.fetch.bind(window);
    window.fetch = async (url, init) => {
      const response = await original(url, init);
      if (url.endsWith?.('/messages') && JSON.parse(init.body).text === 'A-late') await new Promise(resolve => window.releaseAck = resolve);
      return response;
    };
    window.cleanWorkspaceTest = () => { localStorage.clear(); sessionStorage.clear(); };
  }` })
  await page.goto(base + '/#/manager'); await page.waitForSelector('#mgr-input'); await add(a)
  await send(page, 'A-one'); await waitForMessage(page, '已记录'); const a1 = await selected()
  await click(page, button('新对话')); await send(page, 'A-two'); const a2 = await selected()
  await click(page, '.mgr-chat-history > button'); await page.waitForSelector('.mgr-chat-history[data-expanded="false"]')
  await selectChat(a1); await checkChat(a1, ['A-one'], [a1, a2])
  await add(b); await send(page, 'B-one'); const b1 = await selected()
  await checkChat(b1, ['B-one'], [b1])
  await switchTo(a); await checkChat(a1, ['A-one'], [a1, a2])
  await page.fill('#mgr-input', 'A-late'); await click(page, '[aria-label="发送消息"]:enabled')
  await page.waitForFunction(() => !!window.releaseAck); await switchTo(b)
  await page.evaluate(() => window.releaseAck()); await checkChat(b1, ['B-one'], [b1])
  await click(page, button('新对话')); await page.fill('#mgr-input', 'B-draft')
  await click(page, button('我的设置'))
  await click(page, button('工作流'))
  await page.waitForSelector('[aria-label="搜索工作流"]')
  await click(page, 'dialog.settings-center [aria-label="关闭"]')
  await page.waitForFunction(() => document.querySelector('#mgr-input')?.value === 'B-draft' &&
    document.querySelectorAll('[aria-label="对话内容"] article').length === 0)
  await switchTo(a); await checkChat(a1, ['A-one', 'A-late'], [a1, a2])
  await switchTo(b); await page.waitForFunction(() => document.querySelector('#mgr-input')?.value === 'B-draft')
  await add(a + sep + '.', a); await checkChat(a1, ['A-one', 'A-late'], [a1, a2])
  await stop(); await start(); await page.evaluate(() => sessionStorage.clear()); await page.reload()
  await current(a); await checkChat(a1, ['A-one', 'A-late'], [a1, a2])
  await checkHistory([a, b]); await click(page, '.workspace-row[data-selected="true"] .agent-profile'); await click(page, button('移入回收箱')); await current('')
  assert.equal(await readFile(join(a, 'keep.txt'), 'utf8'), 'kept')
  await page.reload(); await page.waitForSelector('#mgr-input'); await current(''); await checkHistory([b])
  await add(a); await checkChat(a1, ['A-one', 'A-late'], [a1, a2]); await send(page, 'A-back')
  await checkChat(a1, ['A-one', 'A-late', 'A-back'], [a1, a2]); await switchTo(b); await checkChat(b1, ['B-one'], [b1])
  console.log('workspace switch, late acknowledgement, draft, restart, removal and restore passed')
  await verifyGitPanel({ page, root, a, b, add, switchTo, selectChat, a2 })
  await switchTo(a); await selectChat(a1)
  await click(page, '.workspace-row[data-selected="true"] .agent-profile')
  await click(page, button('重命名 Agent'))
  await page.fill('dialog[open] input[required]', '新项目')
  await click(page, button('重命名'))
  const renamed = join(root, '新项目')
  await current(renamed)
  await page.waitForFunction(() => document.querySelectorAll('dialog[open]').length === 1 &&
    document.querySelector('.agent-detail-name strong')?.textContent === '新项目')
  assert.equal(await page.evaluate(() => !!document.activeElement?.closest('.agent-detail-name')), false)
  await click(page, '.agent-detail-modal [aria-label="关闭"]')
  await checkChat(a1, ['A-one', 'A-late', 'A-back'], [a1, a2])
  assert.equal(await readFile(join(renamed, 'keep.txt'), 'utf8'), 'kept')
  await page.reload(); await current(renamed); await checkHistory([b, renamed, join(root, 'plain')])
} finally {
  try { await page?.evaluate(() => window.cleanWorkspaceTest?.()) } finally {
    try { await task?.finish({ keep: [] }) } finally {
      await stop(); provider.closeAllConnections(); provider.close(); await rm(root, { recursive: true, force: true })
    }
  }
}
