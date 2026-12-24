import { Type } from 'typebox'
import { strict as assert } from 'node:assert'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'

import type { AgentTool } from '@earendil-works/pi-agent-core'
import type { SubagentRun } from '../shared/types'
import { askPlanner, configurePi, discoverAgents, executeAgent, executeManagerTask } from './agents.js'
import { fetchProviderModels, readCatalog, readPiConfig, importLocalProvidersIfNeeded, importPiConfig, removeProvider, setDefaultSource, saveCustomProvider, setEnabledModels, setImageRoute } from './agents-config.js'
import { managerModels } from './manager-models.js'
import { liveManager, updateLiveChoice, type LiveManager } from './live-agent.js'
import { workspaceTools } from './agents-tools.js'
import { assistantText, redactKeys, thinkingPreview } from './agents-output.js'
import { InputRequired } from './clarification.js'
import { Store } from './store'
import { normalModelHistory } from './model-history'
import type { ManagerMessage } from '../shared/manager'
import { replyLanguageKey } from '../shared/alpha-settings'
import { alphaControlTool } from './alpha-control'
import { setSettingEnabled } from './switch-settings'
import { capabilities } from '../shared/capabilities'
import { capabilitySettings, updateCapability } from './capability-settings'
import { currentTool } from './tool-activity.js'
import type { ToolCall } from '../shared/tool-call.js'

const clarificationHandoff = {
  kind: 'message' as const, role: 'user' as const, messageId: 'request', contextId: 'run',
  parts: [{ kind: 'text' as const, text: '确认需求' }],
}

test('visible stream accepts prose immediately, separates blocks and withholds split control lines', () => {
  const messages: string[] = []
  const stream = assistantText(delta => messages.push(delta), true, true, 'test-secret')
  stream.write('早期结果 test-')
  assert.deepEqual(messages, ['早期结果 '])
  stream.write('secret。')
  stream.end()
  stream.write(' GOAT_AS')
  stream.write('K_USER\r\n回答问题？')
  stream.end()
  stream.write('已复查\nGO')
  stream.write('AT_REMAINING=0\n')
  stream.end()
  assert.equal(messages.join(''), '早期结果 [已隐藏凭据]。\n\n已复查\n')
})

test('thinking preview masks split keys before clipping streamed and final text', () => {
  const preview = thinkingPreview(new Set(['fixture-secret']))
  const prefix = 'a'.repeat(100000) + 'fixture-'
  const suffix = 'secret' + 'b'.repeat(16378)
  preview.write(prefix)
  assert.equal(preview.current(), 'a'.repeat(16384))
  preview.write(suffix)
  const summary = preview.current()
  assert.ok(summary.length <= 16384 && summary.endsWith('b'.repeat(16378)))
  assert.doesNotMatch(summary, /fixture|secret/)
  assert.equal(preview.end(prefix + suffix), summary)
})

test('clipped diff previews mask a credential cut at the preview boundary', () => {
  const keys = new Set(['fixture-secret'])
  const patch = '-fixture-secret\n+fixture-sec'
  assert.equal(redactKeys(patch, keys, true), '-[已隐藏凭据]\n+[已隐藏凭据]')
  assert.equal(redactKeys(patch, keys), '-[已隐藏凭据]\n+fixture-sec')
})

function setEnv(t: TestContext, updates: Record<string, string | undefined>) {
  for (const [name, value] of Object.entries(updates)) {
    const previous = process.env[name]
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
    t.after(() => {
      if (previous === undefined) delete process.env[name]
      else process.env[name] = previous
    })
  }
}

async function fixtureDir(t: TestContext) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'alpha-agent-test-')))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

test('shared capability settings reject role-scoped writes and ignore unlisted switches', async t => {
  const dir = await fixtureDir(t)
  setEnv(t, { ALPHA_DATA_DIR: dir })
  new Store(dir, []).close()
  setSettingEnabled('disabled-tool:', 'read', false)
  const saved = updateCapability({ id: 'browser_use', enabled: false })
  assert.deepEqual(saved.disabled, ['browser_use'])
  for (const role of ['alpha', 'subagent']) {
    assert.throws(() => updateCapability({ role, id: 'browser_use', enabled: true }), { status: 400 })
    assert.deepEqual(capabilitySettings(), saved)
  }
})

test('Pi executes a real SDK tool loop using imported settings after the source changes', async (t) => {
  const dir = await fixtureDir(t)
  const codex = join(dir, '.codex')
  const claude = join(dir, '.claude')
  const data = join(dir, 'data')
  const cwd = join(dir, 'workspace')
  await Promise.all([cwd, codex, claude].map((path) => mkdir(path)))
  setEnv(t, {
    CODEX_HOME: codex,
    CLAUDE_CONFIG_DIR: claude,
    ALPHA_DATA_DIR: data,
    OPENAI_API_KEY: undefined,
    ANTHROPIC_API_KEY: undefined,
    ANTHROPIC_AUTH_TOKEN: undefined,
    ANTHROPIC_MODEL: undefined,
    ANTHROPIC_DEFAULT_SONNET_MODEL: undefined,
    CLAUDE_DESKTOP_CONFIG_DIR: join(dir, 'desktop'),
    ANTHROPIC_BASE_URL: undefined,
    CLAUDE_CODE_USE_BEDROCK: undefined,
    CLAUDE_CODE_USE_VERTEX: undefined,
    CLAUDE_CODE_USE_FOUNDRY: undefined,
  })

  const requests: { url: string; model: string; auth?: string; body: string }[] = []
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk.toString()
    requests.push({
      url: req.url!,
      model: JSON.parse(body).model,
      auth: req.headers.authorization,
      body,
    })
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    const event = (type: string, fields: Record<string, unknown>) => {
      res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`)
    }
    if (req.url?.startsWith('/v1/responses')) {
      const hasToolOutput = JSON.parse(body).input.some((item: { type?: string }) => item.type === 'function_call_output')
      const mockDesktop = body.includes('桌面隔离测试') && !hasToolOutput
      const item =
        body.includes('auto-review-fixture') && !hasToolOutput ? { type: 'function_call', id: 'fc_bad', call_id: 'bad', name: 'write', arguments: JSON.stringify({ path: 'add.js', content: 'export const add = (a,b) => a-b' }) } :
        body.includes('auto-review-fixture') && body.includes('变动路径') && !JSON.parse(body).input.some((item: { call_id?: string }) => item.call_id === 'fix') ? { type: 'function_call', id: 'fc_fix', call_id: 'fix', name: 'write', arguments: JSON.stringify({ path: 'add.js', content: 'export const add = (a,b) => a+b' }) } :
        body.includes('读取本地测试图片') && !hasToolOutput ? { type: 'function_call', id: 'fc_image', call_id: 'call_image', name: 'read', arguments: '{"path":"pixel.png"}' } :
        mockDesktop ? { type: 'function_call', id: 'fc_screen', call_id: 'call_screen', name: 'fixture_window', arguments: '{}' } :
        requests.length === 1 || (body.includes('切换来源测试') && !hasToolOutput)
          ? {
              type: 'function_call',
              id: 'fc_1',
              call_id: 'call_1',
              name: body.includes('切换来源测试') ? 'read' : 'write',
              arguments: body.includes('切换来源测试') ? JSON.stringify({ path: 'draft.txt' }) : JSON.stringify({ path: 'draft.txt', content: 'workflow artifact' }),
            }
          : {
              type: 'message',
              id: 'msg_1',
              role: 'assistant',
              content: [{ type: 'output_text', text: '任务完成' }],
            }
      event('response.created', { response: { id: 'resp_1' } })
      if (requests.length === 1) {
        for (const block of [
          { type: 'reasoning', id: 'rs_1', summary: [{ type: 'summary_text', text: 'private reasoning' }] },
          { type: 'message', id: 'msg_progress', role: 'assistant', phase: 'commentary', content: [{ type: 'output_text', text: '先更新草稿。' }] },
        ]) {
          event('response.output_item.added', { item: block })
          event('response.output_item.done', { item: block })
        }
      }
      event('response.output_item.added', { item })
      event('response.output_item.done', { item })
      event('response.completed', { response: { id: 'resp_1', status: 'completed' } })
    } else {
      event('message_start', { message: { id: 'msg_2', usage: {} } })
      event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } })
      const chunks = body.includes('ALPHA_ASK_USER') ? ['ALPHA_A', 'SK_USER\n需要哪些功能？']
        : body.includes('分片遮盖测试') ? ['已处理 fixture-claude-', 'token 完成'] : ['Claude ', '回复']
      for (const text of chunks) event('content_block_delta', { index: 0, delta: { type: 'text_delta', text } })
      event('content_block_stop', { index: 0 })
      event('message_delta', { delta: { stop_reason: 'end_turn' }, usage: {} })
      event('message_stop', {})
    }
    res.end()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port
  const key = 'fixture-codex-key'
  const config = `model="gateway-model"
model_provider="gateway"
[model_providers.gateway]
base_url="${base}/v1"
wire_api="responses"
experimental_bearer_token="${key}"`
  await writeFile(join(codex, 'config.toml'), config)
  await writeFile(
    join(claude, 'settings.json'),
    JSON.stringify({
      env: {
        ANTHROPIC_AUTH_TOKEN: 'fixture-claude-token',
        ANTHROPIC_MODEL: 'fixture-claude-model',
        ANTHROPIC_BASE_URL: base,
      },
    }),
  )
  const first = await discoverAgents()
  assert.equal(first.selectedSource, null)
  assert.deepEqual(first.sources.filter(source => source.available).map(source => source.id), ['codex', 'claude'])
  assert.doesNotMatch(JSON.stringify(first), /fixture-codex-key|fixture-claude-token/)
  assert.deepEqual(first.agents.map(agent => agent.id), ['pi'])
  const saved = await configurePi('codex')
  assert.equal(saved.selectedSource, 'codex')
  assert.equal(saved.agents[0].defaultModel, 'gateway-model')
  assert.doesNotMatch(JSON.stringify(saved), /fixture-codex-key|fixture-claude-token/)
  await writeFile(join(codex, 'config.toml'), config.replace(key, 'rotated-key'))

  const request = {
    agent: 'pi' as const,
    prompt: '完成任务',
    cwd,
    // Independent SDK turns should not share a deadline that started during fixture setup.
    get signal() { return AbortSignal.timeout(10_000) },
  }
  await writeFile(join(cwd, 'draft.txt'), 'original draft ' + key, { mode: 0o700 })
  const existingMode = (await stat(join(cwd, 'draft.txt'))).mode
  const activities: string[] = []
  const summaries: string[] = []
  const calls: ToolCall[] = []
  const prose: string[] = []
  assert.equal(await executeAgent({ ...request, onText: delta => prose.push(delta), onActivity: (message, summary) => {
    assert.ok(message)
    activities.push(message)
    if (summary) summaries.push(summary)
    const call = currentTool.getStore()
    if (call) calls.push(call)
  } }), '任务完成')
  assert.equal(prose.join(''), '先更新草稿。\n\n任务完成')
  assert.deepEqual(summaries, ['private reasoning'])
  assert.doesNotMatch(activities.join('\n'), /private reasoning|先更新草稿/)
  assert.equal(activities[0], '正在请求模型')
  assert.ok(activities.includes('正在write draft.txt'))
  assert.ok(activities.includes('write draft.txt（已完成）'))
  assert.doesNotMatch(activities.join('\n'), /workflow artifact|rotated-key|任务完成/)
  assert.deepEqual(calls.map(call => [call.state, call.label, call.target]), [
    ['running', 'write', 'draft.txt'], ['succeeded', 'write', 'draft.txt'],
  ])
  assert.equal(calls[0].id, calls[1].id)
  assert.deepEqual(JSON.parse(calls[0].argumentPreview!), { path: 'draft.txt', content: 'workflow artifact' })
  assert.equal(calls[1].argumentPreview, calls[0].argumentPreview)
  assert.match(calls[1].resultText!, /Saved draft.txt/)
  assert.equal(calls[0].durationMs, undefined)
  assert.equal(calls[0].resultSummary, undefined)
  assert.equal(calls[1].resultSummary, '已写入 17 字节')
  assert.equal(calls[0].diff, undefined)
  assert.equal(calls[1].diff?.added, 1)
  assert.equal(calls[1].diff?.deleted, 1)
  assert.match(calls[1].diff?.patch ?? '', /^-original draft \[已隐藏凭据\]$/m)
  assert.match(calls[1].diff?.patch ?? '', /^\+workflow artifact$/m)
  assert.ok(typeof calls[1].durationMs === 'number' && calls[1].durationMs >= 0)
  assert.doesNotMatch(JSON.stringify(calls), /fixture-codex-key|rotated-key/)
  assert.equal(await readFile(join(cwd, 'draft.txt'), 'utf8'), 'workflow artifact')
  assert.equal((await stat(join(cwd, 'draft.txt'))).mode, existingMode)
  assert.equal(requests.length, 2)
  assert.equal(requests[0].model, 'gateway-model')
  assert.equal(requests[0].auth, 'Bearer fixture-codex-key')
  assert.match(requests[1].body, /Saved draft.txt/)
  const hasGrep = (index: number) => JSON.parse(requests[index].body).tools.some((tool: { name: string }) => tool.name === 'grep')
  assert.ok(hasGrep(0))
  updateCapability({ id: 'grep', enabled: false })
  await configurePi('codex')
  await rm(join(codex, 'config.toml'))
  assert.equal((await discoverAgents()).agents[0].available, true)
  await executeAgent({ ...request, model: 'gateway-reasoner', reasoningEffort: 'high' })
  assert.ok(!hasGrep(2))
  updateCapability({ id: 'grep', enabled: true })
  assert.equal(requests[2].auth, 'Bearer rotated-key')
  assert.equal(requests[2].model, 'gateway-reasoner')
  assert.equal(JSON.parse(requests[2].body).reasoning.effort, 'high')
  const both = await configurePi('claude')
  assert.equal(both.selectedSource, 'codex')
  assert.deepEqual(both.configs?.map(config => config.source), ['codex', 'claude'])
  await setDefaultSource('claude')
  assert.equal(await executeAgent(request), 'Claude 回复')
  assert.match(requests[3].url, /^\/v1\/messages/)
  assert.ok(hasGrep(3))
  assert.equal(requests[3].model, 'fixture-claude-model')
  assert.equal(requests[3].auth, 'Bearer fixture-claude-token')
  await executeAgent({ ...request, model: 'claude-sonnet-4-6', reasoningEffort: 'low' })
  assert.equal(requests[4].model, 'claude-sonnet-4-6')
  assert.equal(JSON.parse(requests[4].body).thinking.budget_tokens, 2048)
  const liveText: string[] = []
  const onText = (delta: string) => { liveText.push(delta) }
  assert.equal(await executeAgent({ ...request, prompt: '分片遮盖测试', onText }), '已处理 [已隐藏凭据] 完成')
  assert.deepEqual(liveText, ['已处理 ', '[已隐藏凭据] 完成'])
  liveText.length = 0
  await assert.rejects(
    executeAgent({ ...request, handoff: clarificationHandoff, onText }),
    (error: unknown) => error instanceof InputRequired && error.message === '需要哪些功能？',
  )
  assert.deepEqual(liveText, [])
  const live: LiveManager = { choice: { agent: 'pi', model: 'same-name', source: 'codex' } }
  const result = await liveManager.run(live, () => askPlanner('pi', 'Respond directly.', '切换来源测试', request.signal, cwd, message => {
    if (message.startsWith('正在read')) live.choice = { agent: 'pi', model: 'same-name', source: 'claude' }
  }, []))
  assert.equal(result, 'Claude 回复')
  assert.deepEqual(requests.slice(-2).map(({ url, auth, model }) => [url, auth, model]), [
    ['/v1/responses', 'Bearer rotated-key', 'same-name'],
    ['/v1/messages?beta=true', 'Bearer fixture-claude-token', 'same-name'],
  ])
  for (const enabled of [false, true]) {
    await rm(join(cwd, 'add.js'), { force: true })
    const reviewStarts: string[] = []
    await liveManager.run({ choice: { agent: 'pi', model: 'same-name', source: 'codex' } }, () =>
      executeManagerTask('pi', 'auto-review-fixture', cwd, request.signal, { chatId: 'review', autoReview: enabled, browserTools: [], onReviewStart: message => reviewStarts.push(message) }))
    assert.equal(reviewStarts.length, Number(enabled))
    assert.equal(await readFile(join(cwd, 'add.js'), 'utf8'), enabled ? 'export const add = (a,b) => a+b' : 'export const add = (a,b) => a-b')
  }
  const nonvisual: LiveManager = { choice: { agent: 'pi', model: 'same-name', source: 'codex' } }
  const switched = await liveManager.run(nonvisual, () => executeManagerTask('pi', '切换来源测试', cwd, request.signal, {
    chatId: 'switch', browserTools: [],
    desktopFactory: () => [{ name: 'fixture_window', label: '模拟窗口', parameters: Type.Object({}), description: 'Registration only',
      async execute() { throw new Error('unexpected call') } }],
    onActivity(label) { if (label.startsWith('正在read')) nonvisual.choice = { agent: 'pi', model: 'same-name', source: 'claude' } },
  }))
  assert.equal(switched, 'Claude 回复')
  assert.match(requests.at(-2)!.body, /fixture_window/)
  assert.doesNotMatch(requests.at(-1)!.body, /fixture_window/)
  // A desktop-only assignment must not become an ordinary text prompt when
  // the platform has no tools or its recipient changes before the first stream.
  for (const unavailable of [true, false]) {
    const live: LiveManager = { choice: { agent: 'pi', source: 'codex', model: 'gpt-4o' } }
    const start: number = requests.length
    await assert.rejects(liveManager.run(live, () => executeManagerTask('pi', 'desktop only', cwd, request.signal, {
      chatId: 'desktop-only', desktopOnly: true, browserTools: [], desktopFactory: () => unavailable ? [] : [{
        name: 'fixture_window', label: 'Test', description: 'Test', parameters: Type.Object({}), async execute() { throw new Error('unexpected') },
      }], onActivity(label) { if (label === '正在请求模型') updateLiveChoice(live, { ...live.choice!, source: 'claude' }) },
    })), unavailable ? /没有可用的桌面工具/ : /模型或供应商已切换/)
    assert.equal(requests.length, start)
  }
  // No OS tools: only a synthetic Pi tool result and the captured model wire.
  for (const change of ['none', 'source', 'model', 'before-call'] as const) {
    const live: LiveManager = { choice: { agent: 'pi', model: 'gpt-4o', source: 'codex' } }
    const data = Buffer.from('synthetic-private-pixels').toString('base64')
    const start: number = requests.length
    let executed = 0, revokedDuringExecution: boolean | undefined
    let binding!: AbortSignal
    const tool: AgentTool = { name: 'fixture_window', label: '模拟窗口', parameters: Type.Object({}), description: 'Synthetic result', async execute() {
      executed++
      if (change === 'source') updateLiveChoice(live, { ...live.choice!, source: 'claude' })
      if (change === 'model') updateLiveChoice(live, { ...live.choice!, model: 'other-model' })
      revokedDuringExecution = binding.aborted
      return { content: [{ type: 'image', mimeType: 'image/png', data }], details: {} }
    } }
    const answer = liveManager.run(live, () => executeManagerTask('pi', '桌面隔离测试', cwd, request.signal, {
      chatId: 'desktop-test', desktopOnly: change === 'none', browserTools: [], desktopFactory(provider, images, signal) {
        assert.ok(provider.includes('127.0.0.1') && provider.includes('gpt-4o'))
        assert.doesNotMatch(provider, /fixture-codex-key|rotated-key/)
        assert.equal(images, true)
        binding = signal
        assert.ok(!signal.aborted)
        return [tool]
      }, onActivity(label) {
        if (change === 'before-call' && label === '正在fixture_window') live.choice = { ...live.choice!, source: 'claude' }
      },
    }))
    if (change === 'none') {
      assert.equal(await answer, '任务完成')
      assert.ok(requests.at(-1)!.body.includes(data))
      const names: string[] = JSON.parse(requests[start].body).tools.map((tool: { name: string }) => tool.name)
      assert.deepEqual(names.sort(), ['fixture_window', 'memory'])
    } else {
      await assert.rejects(answer, { status: 409, message: /模型或供应商已切换/ })
      assert.equal(requests.length, start + 1, 'must stop before sending the transcript to the new recipient')
    }
    assert.equal(executed, change === 'before-call' ? 0 : 1)
    if (executed) assert.equal(revokedDuringExecution, change !== 'none')
    assert.equal(binding.aborted, true, 'a finished turn cannot retain an approval')
  }
  await writeFile(join(claude, 'settings.json'), JSON.stringify({
    model: 'sonnet',
    env: { ANTHROPIC_DEFAULT_SONNET_MODEL: 'custom-sonnet', ANTHROPIC_API_KEY: 'fixture-claude' },
  }))
  assert.equal((await configurePi('claude')).agents[0].defaultModel, 'custom-sonnet')

  await writeFile(
    join(codex, 'auth.json'),
    '{"auth_mode":"chatgpt","tokens":{"access_token":"login-only"}}',
  )
  await assert.rejects(() => configurePi('codex'), /登录会话/)
  assert.equal((await discoverAgents()).selectedSource, 'claude')
  await executeAgent({ ...request, source: 'codex' })
  assert.equal(requests.at(-1)?.auth, 'Bearer rotated-key')

  const pixel = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNg/McAAAIDAQDNbqvSAAAAAElFTkSuQmCC'
  await writeFile(join(cwd, 'pixel.png'), Buffer.from(pixel, 'base64'))
  // The relay lists the model without modalities. Read the current Codex catalog
  // even for an already-saved relay; no reimport or network lookup is needed.
  await writeFile(join(codex, 'models_cache.json'), JSON.stringify({ models: [
    { slug: 'gpt-6-astra', input_modalities: ['text', 'image'] },
    { slug: 'text-only', input_modalities: ['text'] },
  ] }))
  for (const [before, model] of [['gpt-4o', 'gpt-4o'], ['gateway-model', 'gpt-6-astra'], ['gpt-6-astra', 'gateway-model'], ['gateway-model', 'text-only']]) {
    const live: LiveManager = { choice: { agent: 'pi', source: 'codex', model: before } }
    await liveManager.run(live, () => askPlanner('pi', 'Read the requested file.', '读取本地测试图片', request.signal, cwd, label => {
      if (label === '正在请求模型') updateLiveChoice(live, { ...live.choice!, model })
    }, []))
    assert.equal(requests.at(-1)!.model, model)
    const output = JSON.parse(requests.at(-1)!.body).input.find((item: { type: string }) => item.type === 'function_call_output').output
    if (model !== 'text-only') {
      const image = output.find((part: { type: string }) => part.type === 'input_image')
      assert.match(image.image_url, /^data:image\/png;base64,/)
    } else {
      assert.equal(typeof output, 'string')
      assert.match(output, /图片|image/i)
      assert.ok(!output.includes(pixel))
    }
  }
})

// Real parent/child SDK loops; only the HTTP model responses are scripted.
for (const imageEnabled of [true, false]) test(`manager and specialists inherit tool declarations and receive background reports (images ${imageEnabled ? 'on' : 'off'})`, async t => {
  const cwd = await fixtureDir(t)
  setEnv(t, { ALPHA_DATA_DIR: cwd, CODEX_HOME: cwd, PI_CODING_AGENT_DIR: cwd })
  const skillIds = ['fixture-manager-skill', 'fixture-worker-skill']
  for (const id of skillIds) {
    const directory = join(cwd, 'skills', id)
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'SKILL.md'), `---
name: ${id}
description: Use ${id}
---
Body of ${id}`)
  }
  type ImageDeclaration = { description: string; parameters: { required: string[]; properties: Record<string, { type: string }> } }
  const requests: { child: boolean; input: string; tools: string[]; instructions: string; image?: ImageDeclaration }[] = []
  const server = createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ data: [] }))
      return
    }
    let body = ''
    for await (const bytes of req) body += bytes
    const payload = JSON.parse(body)
    const input = JSON.stringify(payload.input)
    const tools: string[] = payload.tools.map((item: { name: string }) => item.name)
    const instructions = payload.instructions ?? payload.input.find((message: { role?: string }) => message.role === 'developer' || message.role === 'system').content
    const child = instructions.includes('在同一工作区使用提供的工具。')
    requests.push({ child, input, tools, instructions, image: payload.tools.find((item: { name: string }) => item.name === 'generate_image') })
    const tag = /case-(manager|specialist1|specialist2)/.exec(input)?.[0]
    const output = payload.input.some((item: { type?: string }) => item.type === 'function_call_output')
    const call = (name: string, args: object, n = 1) => ({ type: 'function_call', id: 'fc_' + n, call_id: 'call_' + n, name, arguments: JSON.stringify(args) })
    const say = (text: string) => ({ type: 'message', role: 'assistant', id: 'msg', content: [{ type: 'output_text', text }] })
    const items: (ReturnType<typeof say> | ReturnType<typeof call>)[] = child ? output ? [say(input.includes('workspace-proof') ? tag + ':read' : 'missing file')] : [call('read', { path: 'proof.txt' })]
      : output ? [say(input.includes(tag + ':read') ? 'received ' + tag + ':read' : 'Waiting for the report.')]
      : [call('spawn', { task: tag + ' read proof.txt' })]
    if (child && !output && tools.includes('read_skill')) {
      items.push(call('read_skill', { id: tag === 'case-specialist1' ? skillIds[1] : skillIds[0] }, 2))
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    function event(type: string, fields: Record<string, unknown>) { res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`) }
    event('response.created', { response: { id: 'resp' } })
    for (const item of items) {
      event('response.output_item.added', { item })
      event('response.output_item.done', { item })
    }
    event('response.completed', { response: { id: 'resp', status: 'completed' } })
    res.end()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  await writeFile(join(cwd, 'AGENTS.md'), 'project-rule-from-workspace')
  await writeFile(join(cwd, 'proof.txt'), 'workspace-proof')
  await writeFile(join(cwd, 'config.toml'), `model="fixture"\nmodel_provider="fixture"\n[model_providers.fixture]\nbase_url="http://127.0.0.1:${(server.address() as AddressInfo).port}/v1"\nwire_api="responses"\nexperimental_bearer_token="fixture-key"`)
  await importPiConfig('codex')
  await setDefaultSource('codex')
  const imageSource = await saveCustomProvider({ name: 'Image fixture', protocol: 'openai-responses',
    key: 'fixture-image-key', baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, models: ['fixture-image'] })
  await setImageRoute(imageEnabled ? { source: imageSource, model: 'fixture-image' } : { source: null })
  const controlStore = new Store(cwd, [])
  t.after(() => controlStore.close())
  const ids = new Set<string>()
  await Promise.all(['manager', 'specialist1', 'specialist2'].map(async role => {
    const signal = AbortSignal.timeout(15000)
    const records: SubagentRun[] = [], parentCalls: string[] = []
    const onSubagent = (record: SubagentRun) => {
      assert.equal(record.status, 'running')
      assert.equal(record.liveText, undefined)
      records.push(record)
      return () => {}
    }
    const onActivity = () => { const call = currentTool.getStore(); if (call) parentCalls.push(call.id) }
    const prompt = 'current-turn-context case-' + role
    const requestOwners: (string | undefined)[] = []
    const live: LiveManager = { chatId: role, onContext: (_snapshot, newRequest, owner) => { if (newRequest) requestOwners.push(owner) } }
    const answer = role === 'manager' ? await liveManager.run(live, () => executeManagerTask('pi', prompt, cwd, signal, { chatId: role, browserTools: [], onActivity, onSubagent,
      workspacePath: cwd, controlTool: alphaControlTool(controlStore, cwd, cwd, () => { throw new Error('unexpected project creation') }),
      desktopFactory(_provider, images) {
        assert.equal(images, true)
        return [{ name: 'fixture_window', label: '模拟窗口', parameters: Type.Object({}), description: 'Registration only',
          async execute() { throw new Error('unexpected desktop call') } }]
      },
    }))
      : await executeAgent({ agent: 'pi', prompt, cwd, signal, onActivity, onSubagent, contextRecorder: live })
    assert.equal(answer, 'received case-' + role + ':read')
    assert.equal(records.length, 1)
    const [record] = records
    assert.ok(requestOwners.includes(undefined))
    assert.ok(requestOwners.filter(id => id === record.subagentId).length >= 2)
    ids.add(record.subagentId)
    assert.equal(record.output, 'case-' + role + ':read')
    assert.equal(record.status, 'succeeded')
    assert.deepEqual(new Set(parentCalls), new Set([record.parentToolCallId]))
    assert.ok(record.activities?.some(entry => entry.tool?.name === 'read' && entry.tool.state === 'succeeded'))
    for (const req of requests.filter(item => item.input.includes('case-' + role))) {
      assert.match(req.instructions, /project-rule-from-workspace/)
      assert.ok(!req.instructions.includes('<tools>'))
      assert.ok(req.tools.includes('read'))
      assert.equal(req.tools.includes('generate_image'), imageEnabled, `${role}, helper=${req.child}`)
      if (imageEnabled) {
        assert.ok(req.image)
        assert.match(req.image.description, /configured Alpha image model/)
        assert.ok(req.image.parameters.required.includes('prompt'))
        assert.ok(!req.image.parameters.required.includes('reference'))
        assert.equal(req.image.parameters.properties.prompt.type, 'string')
        assert.equal(req.image.parameters.properties.reference.type, 'string')
      } else assert.equal(req.image, undefined)
      for (const id of skillIds) {
        const entry = JSON.stringify({ id, description: 'Use ' + id, location: join(cwd, 'skills', id, 'SKILL.md') })
        assert.ok(req.instructions.includes(entry))
      }
      assert.equal(req.tools.includes('alpha_control'), role === 'manager')
      assert.equal(req.tools.includes('fixture_window'), role === 'manager')
      assert.equal(req.tools.includes('computer_use'), role.startsWith('specialist'))
      assert.ok(!['list_files', 'search_files', 'terminal_job'].some(name => req.tools.includes(name)))
      if (role.startsWith('specialist')) assert.ok(req.tools.includes('browser_use'))
    }
    const children = requests.filter(item => item.child && item.input.includes('case-' + role))
    assert.equal(children.length, 2)
    assert.ok(children.some(req => req.input.includes('Body of ' + skillIds[role === 'specialist1' ? 1 : 0])))
    for (const { input, tools } of children) {
      assert.deepEqual(tools.toSorted(), requests.find(req => !req.child && req.input.includes('case-' + role))!.tools.toSorted())
      assert.ok(input.includes('current-turn-context'))
      assert.ok(tools.includes('spawn'))
      assert.ok(tools.includes('shell'))
      assert.ok(tools.includes('write'))
    }
  }))
  assert.equal(ids.size, 3)
  await setImageRoute({ source: null })

  // Inspect the tool schemas actually sent to Pi, including inherited helper tools.
  for (const id of Object.keys(capabilities)) updateCapability({ id, enabled: false })
  assert.throws(() => updateCapability({ id: 'read', enabled: false }))
  assert.deepEqual(capabilitySettings().disabled.toSorted(), Object.keys(capabilities).toSorted())
  const signal = AbortSignal.timeout(15000)
  const onSubagent = () => () => {}
  const checkFrom = requests.length
  await executeAgent({ agent: 'pi', prompt: 'case-specialist1', cwd, signal, onSubagent })
  for (const { tools, instructions } of requests.slice(checkFrom)) {
    assert.deepEqual(tools.toSorted(), ['edit', 'read', 'shell', 'write'])
    assert.doesNotMatch(instructions, /MEMORY\.md|<available_skills>/)
  }
  const alphaStart = requests.length
  await executeManagerTask('pi', 'case-manager', cwd, signal, { chatId: 'caps', browserTools: [], onSubagent,
    workspacePath: cwd, controlTool: alphaControlTool(controlStore, cwd, cwd, () => { throw new Error('disabled project tool ran') }) })
  for (const { tools } of requests.slice(alphaStart)) {
    assert.deepEqual(tools.toSorted(), ['alpha_control', 'edit', 'read', 'shell', 'write'])
  }
  updateCapability({ id: 'computer_use', enabled: true })
  assert.ok(!capabilitySettings().disabled.includes('computer_use'))

})

test('Codex subscriptions use the account session and official Codex Responses endpoint', async t => {
  const dir = await fixtureDir(t)
  setEnv(t, { ALPHA_DATA_DIR: dir, CODEX_HOME: dir, OPENAI_API_KEY: 'unrelated-env-key',
    OPENAI_BASE_URL: 'https://unrelated.invalid' })
  async function signIn(account: string, exp: number) {
    const claims = { exp, 'https://api.openai.com/auth': { chatgpt_account_id: account } }
    const token = 'e30.' + Buffer.from(JSON.stringify(claims)).toString('base64url') + '.sig'
    await writeFile(join(dir, 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt',
      tokens: { access_token: token, refresh_token: 'fixture-refresh' } }))
    return token
  }
  const expires = Math.floor(Date.now() / 1000) + 3600
  const first = await signIn('fixture-account', expires)
  const discovery = await configurePi('codex')
  assert.equal(discovery.selectedSource, 'codex')
  const snapshot = await readFile(join(dir, 'pi.json'), 'utf8')
  assert.ok(!snapshot.includes(first) && !snapshot.includes('fixture-refresh'))
  const sessions: string[] = []
  let account = 'fixture-account'
  let renewed = await signIn(account, expires + 3600)
  t.mock.method(globalThis, 'WebSocket', function () { throw new Error('Offline test') })
  const fetch = t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(String(url), 'https://chatgpt.com/backend-api/codex/responses')
    const headers = new Headers(init.headers)
    assert.equal(headers.get('authorization'), 'Bearer ' + renewed)
    assert.equal(headers.get('chatgpt-account-id'), account)
    const session = headers.get('session-id')
    assert.ok(session)
    assert.equal(headers.get('session-id'), session)
    sessions.push(session)
    const item = { type: 'message', id: 'm1', role: 'assistant', content: [{ type: 'output_text', text: '订阅已连接' }] }
    const events = [{ type: 'response.output_item.added', item }, { type: 'response.output_item.done', item },
      { type: 'response.completed', response: { id: 'r1', status: 'completed' } }]
    return new Response(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''),
      { headers: { 'content-type': 'text/event-stream' } })
  })
  assert.equal(await executeAgent({ agent: 'pi', prompt: '测试', cwd: dir, signal: new AbortController().signal }), '订阅已连接')
  assert.equal(fetch.mock.callCount(), 1)
  const newer = { slug: 'new-codex-vision', context_window: 96000, input_modalities: ['text', 'image', 'audio'] }
  const textOnly = { slug: 'new-codex-text', input_modalities: ['text'] }
  await writeFile(join(dir, 'models_cache.json'), JSON.stringify({ models: [newer, textOnly] }))
  await configurePi('codex')
  assert.deepEqual((await readPiConfig())?.importedModels[0].input, ['text', 'image'])
  assert.equal((await readPiConfig())?.contextWindowFor(newer.slug), 96000)
  async function desktopWith(model: string, chatId = 'chat-a') {
    return liveManager.run({ choice: { agent: 'pi', source: 'codex', model } }, () =>
      executeManagerTask('pi', 'desktop only', dir, AbortSignal.timeout(5000), {
        chatId, desktopOnly: true, browserTools: [], desktopFactory(_provider, images) {
          assert.equal(images, model !== textOnly.slug)
          return [{ name: 'fixture_window', label: '模拟窗口', parameters: Type.Object({}), description: 'Test window',
            async execute() { throw new Error('unexpected desktop call') } }]
        },
      }))
  }
  assert.equal(await desktopWith(newer.slug), '订阅已连接')
  renewed = await signIn(account, expires + 7200)
  await desktopWith(newer.slug)
  await desktopWith(newer.slug, 'chat-b')
  await desktopWith('gpt-5.6-luna')
  assert.match(sessions[1], /^[a-f0-9]{64}$/)
  assert.equal(sessions[1], sessions[2])
  assert.notEqual(sessions[1], sessions[3])
  assert.notEqual(sessions[1], sessions[4])
  const pricing = await readPiConfig()
  assert.ok(pricing && pricing.costFor('gpt-5.6-luna').cacheRead > 0)
  assert.equal(pricing.costFor(newer.slug).cacheRead, 0)
  assert.equal(await desktopWith(textOnly.slug), '订阅已连接')
  // Unknown subscription IDs must not inherit capabilities from a catalog model.
  await writeFile(join(dir, 'config.toml'), 'model="unknown-codex-model"')
  await configurePi('codex')
  assert.deepEqual((await readPiConfig())?.model.input, ['text'])
  const legacy = JSON.parse(await readFile(join(dir, 'pi.json'), 'utf8'))
  legacy.configs[0].model.input = ['text', 'image']
  await writeFile(join(dir, 'pi.json'), JSON.stringify(legacy))
  await assert.rejects(executeManagerTask('pi', 'desktop only', dir, AbortSignal.timeout(5000), {
    chatId: 'unknown-model', desktopOnly: true, browserTools: [], desktopFactory(_provider, images) {
      assert.equal(images, true)
      throw new Error('reached desktop factory')
    },
  }), /reached desktop factory/)
  assert.equal(fetch.mock.callCount(), 6)
  setEnv(t, { CLAUDE_CONFIG_DIR: dir, CLAUDE_DESKTOP_CONFIG_DIR: dir, ANTHROPIC_API_KEY: undefined,
    ANTHROPIC_AUTH_TOKEN: undefined, CLAUDE_CODE_USE_VERTEX: undefined, CLAUDE_CODE_USE_BEDROCK: undefined,
    CLAUDE_CODE_USE_FOUNDRY: undefined })
  account = 'another-account'
  renewed = await signIn(account, expires)
  await importLocalProvidersIfNeeded()
  await assert.rejects(readPiConfig, /账号已切换/)
  await configurePi('codex')
  await desktopWith(newer.slug)
  assert.notEqual(sessions[1], sessions[6])
  await signIn(account, 1)
  await assert.rejects(readPiConfig, /过期/)
  await writeFile(join(dir, 'settings.json'), JSON.stringify({ env: { ANTHROPIC_API_KEY: 'fixture-claude' } }))
  await importLocalProvidersIfNeeded()
  assert.equal((await readPiConfig())?.source, 'claude')
})

test('Codex imports only the selected provider and its explicit catalog', async t => {
  const dir = await fixtureDir(t)
  setEnv(t, { ALPHA_DATA_DIR: dir, CODEX_HOME: dir })
  await writeFile(join(dir, 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt' }))
  const settings = `model="relay/test"
model_provider="relay"
openai_base_url="http://localhost:5566/backend-api/codex/"
model_catalog_json="gateway.json"
[model_providers.relay]
base_url="http://localhost:5566/v1/"
wire_api="responses"
experimental_bearer_token="gateway-only"`
  await writeFile(join(dir, 'gateway.json'), JSON.stringify({ models: [{ slug: 'relay/test' }] }))
  await writeFile(join(dir, 'models_cache.json'), JSON.stringify({ models: [{ slug: 'unrelated' }] }))
  await writeFile(join(dir, 'config.toml'), settings)
  await importPiConfig('codex')
  const imported = await readPiConfig('codex')
  assert.equal(imported?.model.baseUrl, 'http://localhost:5566/v1')
  assert.equal(imported.model.id, 'relay/test')
  assert.equal(imported.key, 'gateway-only')
  assert.deepEqual(imported.importedModels.map(m => m.id), ['relay/test'])
  const saved = JSON.parse(await readFile(join(dir, 'pi.json'), 'utf8'))
  const prices = { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 1.25 }
  saved.configs[0].model.cost = prices
  await writeFile(join(dir, 'pi.json'), JSON.stringify(saved))
  const gateway = await readPiConfig('codex')
  assert.deepEqual(gateway?.model.cost, prices)
  assert.equal(gateway?.costFor('gpt-5.6-luna').cacheRead, 0)
  await writeFile(join(dir, 'config.toml'), settings.replace('gateway.json', 'missing.json'))
  await assert.rejects(importPiConfig('codex'), /模型目录/)
  assert.deepEqual((await readPiConfig('codex'))?.importedModels.map(item => item.id), ['relay/test'])
  setEnv(t, { OPENAI_API_KEY: 'different-provider-key', ALPHA_TEST_RELAY_KEY: undefined })
  const missingKey = settings.replace('experimental_bearer_token="gateway-only"',
    'requires_openai_auth=true\nenv_key="ALPHA_TEST_RELAY_KEY"')
  await writeFile(join(dir, 'config.toml'), missingKey)
  await assert.rejects(importPiConfig('codex'), /配置的 API Key/)
  assert.equal((await readPiConfig('codex'))?.key, 'gateway-only')
  const implicit = settings.replace('model_provider="relay"', '')
  await writeFile(join(dir, 'config.toml'), implicit + `
[model_providers.desktop]
requires_openai_auth=true
base_url="http://localhost:5566/v1"
experimental_bearer_token="desktop-only"`)
  await importPiConfig('codex')
  assert.equal((await readPiConfig('codex'))?.key, 'desktop-only')
  await writeFile(join(dir, 'config.toml'), implicit.replace('localhost:5566/v1', 'localhost:5567/v1'))
  await assert.rejects(importPiConfig('codex'), /专用 API Key/)
})

test('imported Codex uses the dedicated image gateway for listing, selection and generation', async t => {
  const dir = await fixtureDir(t)
  setEnv(t, { ALPHA_DATA_DIR: dir, CODEX_HOME: dir })
  await writeFile(join(dir, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'chat-only' }))
  await writeFile(join(dir, 'config.toml'), '[gpt-image]\nbase_url="https://images.example/v1"\napi_key_env="image-only"')
  await importPiConfig('codex')
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aZ1sAAAAASUVORK5CYII='
  t.mock.method(globalThis, 'fetch', async (url: URL | string, init: RequestInit) => {
    assert.equal(new Headers(init.headers).get('authorization'), 'Bearer image-only')
    if (String(url) === 'https://images.example/v1/models') return Response.json({ data: [{ id: 'gpt-image-2' }, { id: 'chat' }] })
    assert.equal(String(url), 'https://images.example/v1/images/generations')
    assert.equal(JSON.parse(String(init.body)).model, 'gpt-image-2')
    return Response.json({ data: [{ b64_json: png }] })
  })
  assert.deepEqual(await fetchProviderModels({ source: 'codex-image', kind: 'image' }), { models: ['gpt-image-2'], truncated: false })
  const route = { source: 'codex-image', model: 'gpt-image-2' }
  const { automaticImageRoute } = await import('./image-route.js')
  assert.deepEqual(await automaticImageRoute(await readCatalog()), route)
  await setImageRoute(route)
  assert.deepEqual((await readCatalog()).imageRoute, route)
  const { imageTools } = await import('./image-generation.js')
  const [tool] = await imageTools(dir)
  const result = await tool.execute('draw', { prompt: 'test' })
  assert.deepEqual(await readFile(result.details.imagePath), Buffer.from(png, 'base64'))
  await removeProvider('codex')
  assert.equal((await readCatalog()).imageRoute, undefined)
})

test('startup imports every readable source, and leaves an established catalog alone', async t => {
  const dir = await fixtureDir(t)
  setEnv(t, { ALPHA_DATA_DIR: dir, CODEX_HOME: dir, CLAUDE_CONFIG_DIR: dir, CLAUDE_DESKTOP_CONFIG_DIR: dir,
    OPENAI_API_KEY: undefined, ANTHROPIC_API_KEY: undefined, ANTHROPIC_AUTH_TOKEN: undefined,
    CLAUDE_CODE_USE_VERTEX: undefined, CLAUDE_CODE_USE_BEDROCK: undefined, CLAUDE_CODE_USE_FOUNDRY: undefined })
  await importLocalProvidersIfNeeded()
  assert.equal(await readPiConfig(), null)
  await writeFile(join(dir, 'settings.json'), JSON.stringify({ env: { ANTHROPIC_API_KEY: 'fixture-claude' } }))
  assert.deepEqual(await importLocalProvidersIfNeeded(), ['claude'])
  await writeFile(join(dir, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'fixture-openai' }))
  const concurrent = await Promise.all([importLocalProvidersIfNeeded(), importLocalProvidersIfNeeded()])
  assert.deepEqual(concurrent.flat(), ['codex'])
  assert.equal(concurrent.filter(sources => sources.length).length, 1)
  const discovery = await discoverAgents(false)
  assert.deepEqual(discovery.configs?.map(entry => entry.source), ['claude', 'codex'])
  assert.equal(discovery.selectedSource, 'claude')
  await setDefaultSource('claude')
  await removeProvider('codex')
  assert.deepEqual(await importLocalProvidersIfNeeded(), [])
  assert.equal((await readPiConfig())?.source, 'claude')
  assert.deepEqual((await discoverAgents(false)).configs?.map(entry => entry.source), ['claude'])
  await removeProvider('claude')
  assert.deepEqual((await discoverAgents(false)).configs, [])
  // Previously saved empty catalogs can still contain every removal marker.
  await writeFile(join(dir, 'pi.json'), JSON.stringify({ ...await readCatalog(), removedSources: ['codex', 'claude', 'claude-desktop'] }))
  assert.deepEqual(await importLocalProvidersIfNeeded(), ['codex', 'claude'])
  assert.equal((await discoverAgents(false)).providerReminder, undefined)
  assert.deepEqual(await importLocalProvidersIfNeeded(), [])
})

test('explicit concurrent imports preserve the current default and independent configs', async t => {
  const dir = await fixtureDir(t)
  setEnv(t, { ALPHA_DATA_DIR: dir, CODEX_HOME: dir, CLAUDE_CONFIG_DIR: dir,
    OPENAI_API_KEY: 'codex-fixture', ANTHROPIC_API_KEY: 'claude-fixture', ANTHROPIC_AUTH_TOKEN: undefined })
  setEnv(t, { CLAUDE_DESKTOP_CONFIG_DIR: dir })
  const library = join(dir, 'configLibrary')
  await mkdir(library)
  await writeFile(join(library, '_meta.json'), JSON.stringify({ appliedId: 'desktop' }))
  await writeFile(join(library, 'desktop.json'), JSON.stringify({
    inferenceProvider: 'anthropic', inferenceAnthropicApiKey: 'desktop-fixture',
  }))
  assert.equal(await readPiConfig(), null)
  await importPiConfig('claude')
  await importPiConfig('codex')
  assert.equal((await readPiConfig())?.key, 'claude-fixture')
  await assert.rejects(setDefaultSource('claude-desktop'), /先导入/)
  await Promise.all([importPiConfig('claude'), importPiConfig('codex'), importPiConfig('claude-desktop'), setDefaultSource('codex')])
  assert.equal((await readPiConfig())?.key, 'codex-fixture')
  assert.equal((await readPiConfig('claude'))?.key, 'claude-fixture')
  assert.equal((await readPiConfig('claude-desktop'))?.key, 'desktop-fixture')
  assert.equal((await discoverAgents(false)).configs?.length, 3)
  await removeProvider('claude-desktop')
  assert.equal((await readPiConfig())?.source, 'codex')
  await removeProvider('codex')
  assert.equal((await readPiConfig())?.source, 'claude')
  await removeProvider('claude')
  assert.equal(await readPiConfig(), null)
  assert.deepEqual((await discoverAgents()).sources.filter(item => item.available).map(item => item.id), ['codex', 'claude', 'claude-desktop'])
  await importPiConfig('claude-desktop')
  assert.equal((await readPiConfig())?.key, 'desktop-fixture')
})

test('Codex reimport enables a changed default and respects subsequent model selection', async t => {
  const dir = await fixtureDir(t)
  setEnv(t, { ALPHA_DATA_DIR: dir, CODEX_HOME: dir, OPENAI_API_KEY: 'fixture-key' })
  const config = join(dir, 'config.toml')
  const previous = 'gpt-6-astra'
  const next = 'gpt-6.2-astra'
  await writeFile(config, `model="${previous}"`)
  await writeFile(join(dir, 'models_cache.json'), JSON.stringify({ models: [{ slug: previous }, { slug: 'unused' }] }))
  await importPiConfig('codex')
  await setEnabledModels('codex', [previous])

  await writeFile(config, `model="${next}"`)
  await importPiConfig('codex')
  const updated = (await discoverAgents(false)).configs?.find(entry => entry.source === 'codex')
  assert.equal(updated?.defaultModel, next)
  assert.deepEqual(new Set(updated.enabledModels), new Set([previous, next]))

  await setEnabledModels('codex', [previous])
  await importPiConfig('codex')
  const filtered = (await discoverAgents(false)).configs?.find(entry => entry.source === 'codex')
  assert.equal(filtered?.defaultModel, previous)
  assert.deepEqual(filtered.enabledModels, [previous])
})

test('only a current catalog is read; unsupported files are left untouched', async t => {
  const dir = await fixtureDir(t)
  setEnv(t, { ALPHA_DATA_DIR: dir, CODEX_HOME: dir, OPENAI_API_KEY: 'fixture-key' })
  const path = join(dir, 'pi.json')
  await importPiConfig('codex')
  const { configs } = JSON.parse(await readFile(path, 'utf8'))
  for (const value of [{}, { source: 'codex' }, configs[0]]) {
    const original = JSON.stringify(value)
    await writeFile(path, original)
    await assert.rejects(readPiConfig, /pi\.json/)
    assert.equal(await readFile(path, 'utf8'), original)
  }
})

test('Pi planner tools expose read-only workspace access', async t => {
  const dir = await fixtureDir(t)
  const project = join(dir, '示例项目')
  await mkdir(project)
  await writeFile(join(project, 'README.md'), '内部资料')
  const planningTools = workspaceTools(project, { readOnly: true })
  assert.deepEqual(planningTools.map((tool) => tool.name), ['read', 'grep'])
  const read = planningTools.find((tool) => tool.name === 'read')!
  const result = await read.execute('id', { path: 'README.md' })
  assert.deepEqual(result.content, [{ type: 'text', text: '内部资料' }])
  assert.deepEqual(result.details, { resultSummary: '已读取 12 字节' })
  await assert.rejects(read.execute('id', { path: '../settings.json' }), /outside the workspace/)
})


test('custom import persists per-model capabilities and forwards the selected Responses effort', async (t) => {
  const dir = await fixtureDir(t)
  setEnv(t, { ALPHA_DATA_DIR: dir })
  const payloads: { model: string; reasoning?: { effort: string } }[] = []
  let listStatus = 200
  const server = createServer(async (req, res) => {
    if (req.method === 'GET') {
      res.writeHead(listStatus, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ data: [
        { id: 'reasoner', supported_reasoning_levels: [{ effort: 'max' }, { effort: 'xhigh' }, { effort: 'low' }] },
        { id: 'basic', reasoning: false },
      ] }))
      return
    }
    let body = ''
    for await (const chunk of req) body += chunk.toString()
    payloads.push(JSON.parse(body))
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    const item = { type: 'message', id: 'msg', role: 'assistant', content: [{ type: 'output_text', text: 'OK' }] }
    const events = [
      { type: 'response.created', response: { id: 'resp' } },
      { type: 'response.output_item.added', item },
      { type: 'response.output_item.done', item },
      { type: 'response.completed', response: { id: 'resp', status: 'completed' } },
    ]
    res.end(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''))
  })
  t.after(() => server.close())
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`
  const body = { name: 'Fixture', protocol: 'openai-responses', baseUrl, key: 'fixture-key', models: ['reasoner', 'basic', 'manual'] }
  const source = await saveCustomProvider(body)
  const expected = [{ id: 'reasoner', efforts: ['low', 'xhigh', 'max'], effortsSource: 'provider' },
    { id: 'basic', efforts: [], effortsSource: 'provider' }, { id: 'manual', efforts: [], effortsSource: 'unknown' }]
  assert.deepEqual((await readPiConfig(source))?.importedModels, expected)
  listStatus = 503
  await saveCustomProvider({ ...body, key: '' }, source)
  assert.deepEqual((await readPiConfig(source))?.importedModels, expected)
  const request = { agent: 'pi' as const, source, prompt: 'Reply OK', cwd: dir, signal: AbortSignal.timeout(5000) }
  for (const reasoningEffort of ['xhigh', 'max', undefined] as const)
    assert.equal(await executeAgent({ ...request, model: 'reasoner', reasoningEffort }), 'OK')
  assert.equal(await executeAgent({ ...request, model: 'basic', reasoningEffort: 'max' }), 'OK')
  assert.deepEqual(payloads.map(item => [item.model, item.reasoning?.effort]), [
    ['reasoner', 'xhigh'], ['reasoner', 'max'], ['reasoner', undefined], ['basic', undefined],
  ])
})

test('models.dev fills unknown OpenAI efforts, preserves explicit denials and sends selected effort', async t => {
  const dir = await fixtureDir(t)
  setEnv(t, { ALPHA_DATA_DIR: dir })
  const ids = ['gpt-6.1-terra', 'gpt-6.2-sol']
  let metadata: object[] = ids.map(id => ({ id }))
  const payloads: { model: string; reasoning?: { effort: string } }[] = []
  const server = createServer(async (req, res) => {
    if (req.method === 'GET') { res.end(JSON.stringify({ data: metadata })); return }
    let body = ''
    for await (const chunk of req) body += chunk.toString()
    payloads.push(JSON.parse(body))
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    const item = { type: 'message', id: 'msg', role: 'assistant', content: [{ type: 'output_text', text: 'OK' }] }
    res.end([
      { type: 'response.created', response: { id: 'resp' } },
      { type: 'response.output_item.added', item }, { type: 'response.output_item.done', item },
      { type: 'response.completed', response: { id: 'resp', status: 'completed' } },
    ].map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''))
  })
  t.after(() => server.close())
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`
  const body = { name: 'Relay', protocol: 'openai-responses', baseUrl, key: 'fixture-key', models: ids }
  const source = await saveCustomProvider(body)
  const levels = ['low', 'medium', 'high', 'xhigh', 'max']
  const picker = async () => managerModels(await discoverAgents(false)).models.map(({ id, efforts }) => [id, efforts])
  assert.deepEqual(await picker(), ids.map(id => [id, levels]))
  assert.equal(await executeAgent({ agent: 'pi', source, model: ids[0], reasoningEffort: 'max',
    prompt: 'Reply OK', cwd: dir, signal: AbortSignal.timeout(5000) }), 'OK')
  assert.deepEqual(payloads.map(p => p.reasoning?.effort), ['max'])

  metadata = [{ id: ids[0], reasoning: false }, { id: ids[1], supported_reasoning_levels: ['low'] }]
  await saveCustomProvider(body, source)
  assert.deepEqual(await picker(), [[ids[0], []], [ids[1], ['low']]])
  metadata = ids.map(id => ({ id }))
  await saveCustomProvider(body, source)
  assert.deepEqual(await picker(), [[ids[0], []], [ids[1], ['low']]], 'missing metadata must not erase explicit provider limits')
})

test('legacy imported empty OpenAI efforts use the offline catalog without changing selection', async t => {
  const dir = await fixtureDir(t)
  setEnv(t, { ALPHA_DATA_DIR: dir })
  const ids = ['gpt-6.1-terra', 'gpt-6.2-sol']
  t.mock.method(globalThis, 'fetch', async () => Response.json({ data: ids.map(id => ({ id })) }))
  const source = await saveCustomProvider({ name: 'OpenAI', protocol: 'openai-responses',
    baseUrl: 'https://api.openai.com/v1', key: 'fixture-key', models: ids })
  await setEnabledModels(source, [ids[1]])
  const path = join(dir, 'pi.json')
  const saved = JSON.parse(await readFile(path, 'utf8'))
  saved.configs[0].modelCapabilitiesVersion = 3
  saved.configs[0].importedModels = ids.map(id => ({ id, efforts: [] }))
  await writeFile(path, JSON.stringify(saved))
  const config = await readPiConfig(source)
  assert.deepEqual(config?.enabledModels, [ids[1]])
  assert.deepEqual(config?.importedModels.map(m => m.efforts), ids.map(() => ['low', 'medium', 'high', 'xhigh', 'max']))
  assert.deepEqual(managerModels(await discoverAgents(false)).models.map(m => [m.id, m.efforts]),
    [[ids[1], ['low', 'medium', 'high', 'xhigh', 'max']]])
})

test('legacy imported providers read unknown efforts from the catalog and keep a list they reported', async t => {
  const dir = await fixtureDir(t)
  setEnv(t, { ALPHA_DATA_DIR: dir })
  const ids = ['MiniMax-M4', 'MiniMax-M3']
  t.mock.method(globalThis, 'fetch', async () => Response.json({ data: ids.map(id => ({ id })) }))
  const source = await saveCustomProvider({ name: 'MiniMax', protocol: 'openai-completions',
    baseUrl: 'https://api.minimaxi.com/v1', key: 'fixture-key', models: ids })
  const path = join(dir, 'pi.json')
  const legacy = async (efforts?: (id: string) => string[]) => {
    const saved = JSON.parse(await readFile(path, 'utf8'))
    saved.configs[0].modelCapabilitiesVersion = 3
    saved.configs[0].importedModels = ids.map(id => ({ id, ...(efforts && { efforts: efforts(id) }) }))
    await writeFile(path, JSON.stringify(saved))
    return (await readPiConfig(source))?.importedModels.map(model => [model.id, model.efforts])
  }
  assert.deepEqual(await legacy(() => []),
    [[ids[0], ['low', 'medium', 'high', 'xhigh', 'max']], [ids[1], []]], 'an empty legacy list is unknown, not a denial')
  assert.deepEqual(await legacy(id => id === ids[0] ? ['high'] : []), [[ids[0], ['high']], [ids[1], []]],
    'a legacy list the import did report stays authoritative')
  assert.deepEqual(await legacy(),
    [[ids[0], ['low', 'medium', 'high', 'xhigh', 'max']], [ids[1], []]], 'a legacy entry without an efforts key reads as unknown')
  const models = managerModels(await discoverAgents(false)).models
  assert.deepEqual(models.map(model => Object.keys(model)), models.map(() => ['id', 'efforts', 'source', 'sourceName']))
})

test('Responses import enriches listed models from the Codex catalog and retains efforts on refresh failure', async t => {
  const dir = await fixtureDir(t)
  setEnv(t, { ALPHA_DATA_DIR: dir })
  const id = 'gpt-6-astra'
  const body = { name: 'Relay', protocol: 'openai-responses', baseUrl: 'https://relay.invalid/v1',
    key: 'fixture-key', models: [id, 'restricted', 'manual'] }
  const levels = ['low', 'medium', 'high', 'xhigh', 'max']
  const catalog = { models: [
    { slug: id, supported_reasoning_levels: [...levels, 'ultra'].map(effort => ({ effort })) },
    { slug: 'restricted', supported_reasoning_levels: ['high'] },
    { slug: 'manual', supported_reasoning_levels: ['max'] },
  ] }
  let primary: object = { data: [{ id }, { id: 'restricted', reasoning: false }], models: [] }
  let details: object = catalog
  let available = true
  const requests: Request[] = []
  t.mock.method(globalThis, 'fetch', async (url: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(url, init)
    requests.push(req)
    if (!new URL(req.url).searchParams.has('client_version')) return Response.json(primary)
    return available ? Response.json(details) : new Response('', { status: 503 })
  })
  const source = await saveCustomProvider(body)
  const picker = async () => managerModels(await discoverAgents(false)).models.map(({ id, efforts }) => [id, efforts])
  const expected = [[id, levels], ['restricted', []], ['manual', []]]
  assert.deepEqual(await picker(), expected)
  assert.equal(requests.length, 2)
  assert.ok(requests.every(req => req.method === 'GET' && req.headers.get('Authorization') === 'Bearer fixture-key'
    && req.redirect === 'error' && new URL(req.url).pathname === '/v1/models'))
  available = false
  await saveCustomProvider(body, source)
  assert.deepEqual(await picker(), expected)
  available = true
  details = { data: [{ id, supported_reasoning_levels: ['medium'] }] }
  await saveCustomProvider(body, source)
  assert.deepEqual(await picker(), [[id, ['medium']], ['restricted', []], ['manual', []]])
  primary = catalog
  requests.length = 0
  await saveCustomProvider(body, source)
  assert.equal(requests.length, 1)
  assert.deepEqual(await picker(), [[id, levels], ['restricted', ['high']], ['manual', ['max']]])
})

test('changing an existing Qiseek connection to Responses keeps its enabled IDs and resolves aliases', async t => {
  const dir = await fixtureDir(t)
  setEnv(t, { ALPHA_DATA_DIR: dir })
  const ids = ['gpt-6', 'gpt-6.2-astra', 'gpt-5.6', 'codex-auto-review', 'gpt-image-2.6-flare']
  const body = { name: 'qiseek', baseUrl: 'https://aiccc.qiseek.com/v1', protocol: 'openai-completions', key: 'fixture-key', models: ids }
  t.mock.method(globalThis, 'fetch', async (url: RequestInfo | URL) => {
    return Response.json(new URL(String(url)).searchParams.has('client_version')
      ? { models: [{ slug: ids[1], supported_reasoning_efforts: ['high'] }] }
      : { data: ids.map(id => id === 'codex-auto-review' ? { id, reasoning: false } : { id }) })
  })
  const source = await saveCustomProvider(body)
  const enabled = [ids[0], ids[1], ids[4]]
  await setEnabledModels(source, enabled)
  await saveCustomProvider({ ...body, protocol: 'openai-responses', key: '' }, source)
  const config = await readPiConfig(source)
  assert.equal(config?.model.api, 'openai-responses')
  assert.deepEqual(config?.enabledModels, enabled)
  const levels = ['low', 'medium', 'high', 'xhigh', 'max']
  assert.deepEqual(config?.importedModels.map(m => m.efforts), [levels, ['high'], levels, [], []])
  assert.deepEqual(managerModels(await discoverAgents(false)).models.map(m => [m.id, m.efforts]),
    [[ids[0], levels], [ids[1], ['high']], [ids[4], []]])
})

test('image attachments default to enabled unless the model explicitly excludes images', async t => {
  const dir = await fixtureDir(t)
  setEnv(t, { ALPHA_DATA_DIR: dir, CODEX_HOME: dir })
  const models = ['gpt-4o', 'undeclared']
  const requests: string[] = []
  t.mock.method(globalThis, 'fetch', async (url: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(url, init)
    if (req.method === 'GET') return Response.json({ data: [
      { id: models[0], input_modalities: ['text'] }, { id: models[1] },
    ] })
    requests.push(await req.text())
    return new Response('data: {"choices":[{"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } })
  })
  const source = await saveCustomProvider({ name: 'test', protocol: 'openai-completions', key: 'local-test',
    baseUrl: 'https://fixture.invalid/v1', models })
  const describe = (model: string) => executeAgent({ agent: 'pi', source, model, prompt: 'describe', cwd: dir,
    signal: AbortSignal.timeout(5000), attachmentContent: [{ type: 'image', mimeType: 'image/png', data: 'AAAA' }] })
  await assert.rejects(describe(models[0]), { status: 400, message: /模型不支持图片/ })
  assert.equal(requests.length, 0)
  assert.equal(await describe(models[1]), 'OK')
  assert.equal(requests.length, 1)
  const payload = JSON.parse(requests[0])
  assert.equal(payload.model, models[1])
  const image = payload.messages.at(-1).content.find((part: { type: string }) => part.type === 'image_url')
  assert.equal(image.image_url.url, 'data:image/png;base64,AAAA')
})

test('desktop vision accepts verified and undeclared models across endpoints', async (t) => {
  const dir = await fixtureDir(t)
  setEnv(t, { ALPHA_DATA_DIR: dir, CODEX_HOME: dir })
  const ids = ['gpt-6.2-sol', 'gpt-6.2-astra', 'other']
  const body = { name: 'Qiseek', protocol: 'openai-responses', key: 'fixture-key', models: ids }
  t.mock.method(globalThis, 'fetch', async () => Response.json({ data: ids.map(id => ({ id })) }))
  const source = await saveCustomProvider({ ...body, baseUrl: 'https://aiccc.qiseek.com/v1' })
  const otherSource = await saveCustomProvider({ ...body, baseUrl: 'https://other.invalid/v1' })
  await setEnabledModels(source, ids.slice(1))
  assert.equal((await readPiConfig(source))?.model.id, ids[1])
  for (const [recipient, modelId] of [
    [source, ids[1]], [source, ids[2]], [otherSource, ids[1]],
  ] as const) {
    const run = liveManager.run({ choice: { agent: 'pi', source: recipient, model: modelId } }, () =>
      executeManagerTask('pi', '打开计算器', dir, AbortSignal.timeout(5000), {
        chatId: 'qiseek-desktop', desktopOnly: true, browserTools: [], desktopFactory(_provider, images) {
          assert.equal(images, true)
          throw new Error('reached desktop factory')
        },
      }))
    await assert.rejects(run, /reached desktop factory/)
  }
})

test('DeepSeek import uses verified efforts and preserves explicit limits on save', async t => {
  const dir = await fixtureDir(t)
  setEnv(t, { ALPHA_DATA_DIR: dir })
  const id = 'deepseek-flash'
  const body = { name: 'Fixture', protocol: 'openai-completions', baseUrl: 'https://api.deepseek.com/v1', key: 'fixture-key', models: [id] }
  let metadata: Record<string, unknown> = { id }
  const payloads: Record<string, unknown>[] = []
  t.mock.method(globalThis, 'fetch', async (url: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(url, init)
    if (req.method === 'GET') return Response.json({ data: [metadata] })
    assert.equal(req.url, body.baseUrl + '/chat/completions')
    payloads.push(await req.json())
    return new Response('data: {"choices":[{"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } })
  })
  const source = await saveCustomProvider(body)
  const efforts = async () => (await readPiConfig(source))?.importedModels[0].efforts
  assert.deepEqual(await efforts(), ['low', 'high', 'max'])
  for (const reasoningEffort of ['low', 'high', 'max'] as const) {
    assert.equal(await executeAgent({ agent: 'pi', source, model: id, reasoningEffort, prompt: 'Reply OK', cwd: dir, signal: AbortSignal.timeout(5000) }), 'OK')
  }
  assert.deepEqual(payloads.map(p => [p.model, p.thinking, p.reasoning_effort]), ['low', 'high', 'max'].map(level => [id, { type: 'enabled' }, level]))
  for (const supported of [['low'], []]) {
    metadata = { id, supported_reasoning_efforts: supported }
    await saveCustomProvider(body, source)
    metadata = { id }
    await saveCustomProvider(body, source)
    assert.deepEqual(await efforts(), supported)
  }
})

for (const protocol of ['openai-completions', 'openai-responses'] as const) test(protocol + ' DeepSeek V4 import uses verified efforts and preserves explicit limits on save', async t => {
  const dir = await fixtureDir(t)
  setEnv(t, { ALPHA_DATA_DIR: dir })
  const id = 'deepseek-v4-flash'
  const body = { name: 'Fixture', protocol, baseUrl: 'https://api.deepseek.com/v1', key: 'fixture-key', models: [id] }
  let metadata: Record<string, unknown> = { id }
  const payloads: Record<string, unknown>[] = []
  t.mock.method(globalThis, 'fetch', async (url: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(url, init)
    if (req.method === 'GET') return Response.json({ data: [metadata] })
    assert.equal(req.url, body.baseUrl + (protocol === 'openai-responses' ? '/responses' : '/chat/completions'))
    payloads.push(await req.json())
    if (protocol === 'openai-responses') {
      const item = { type: 'message', id: 'msg', role: 'assistant', content: [{ type: 'output_text', text: 'OK' }] }
      const events = [
        { type: 'response.created', response: { id: 'resp' } },
        { type: 'response.output_item.added', item },
        { type: 'response.output_item.done', item },
        { type: 'response.completed', response: { id: 'resp', status: 'completed' } },
      ]
      return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'Content-Type': 'text/event-stream' } })
    }
    return new Response('data: {"choices":[{"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } })
  })
  const source = await saveCustomProvider(body)
  const efforts = async () => (await readPiConfig(source))?.importedModels[0].efforts
  assert.deepEqual(await efforts(), ['low', 'high', 'max'])
  for (const reasoningEffort of ['low', 'high', 'max'] as const) {
    assert.equal(await executeAgent({ agent: 'pi', source, model: id, reasoningEffort, prompt: 'Reply OK', cwd: dir, signal: AbortSignal.timeout(5000) }), 'OK')
  }
  if (protocol === 'openai-responses') assert.deepEqual(payloads.map(p => (p.reasoning as { effort: string }).effort), ['low', 'high', 'max'])
  else assert.deepEqual(payloads.map(p => [p.model, p.thinking, p.reasoning_effort]), ['low', 'high', 'max'].map(level => [id, { type: 'enabled' }, level]))
  for (const supported of [['low'], []]) {
    metadata = { id, supported_reasoning_efforts: supported }
    await saveCustomProvider(body, source)
    metadata = { id }
    await saveCustomProvider(body, source)
    assert.deepEqual(await efforts(), supported)
  }
})


for (const workspaceBound of [false, true]) test(`new project handoff from ${workspaceBound ? 'workspace Agent' : '小A'} runs through real manager SDK loops and writes in the new workspace`, async t => {
  const cwd = await fixtureDir(t)
  setEnv(t, { ALPHA_DATA_DIR: cwd, CODEX_HOME: cwd, PI_CODING_AGENT_DIR: cwd })
  const projectRoot = join(cwd, 'projects')
  await mkdir(projectRoot)
  const parentWorkspace = workspaceBound ? join(projectRoot, '原项目') : undefined
  if (parentWorkspace) await mkdir(parentWorkspace)
  const requests: { tools: string[]; instructions: string }[] = []
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const bytes of req) body += bytes
    const payload = JSON.parse(body)
    const tools = payload.tools.map((tool: { name: string }) => tool.name)
    const instructions: string = payload.instructions ?? payload.input.find((item: { role?: string }) => item.role === 'system' || item.role === 'developer').content
    const parent = !JSON.stringify(payload.input).includes('不要为本次交接重复创建项目')
    requests.push({ tools, instructions })
    const output = payload.input.some((item: { type: string }) => item.type === 'function_call_output')
    const item = output
      ? { type: 'message', role: 'assistant', id: 'msg', content: [{ type: 'output_text', text: parent ? '星笺 agent已经初始化，已开始工作。' : 'ALPHA_ASK_USER\n已写入项目首页。要查看改动吗？' }] }
      : { type: 'function_call', id: 'fc', call_id: 'call', name: parent ? 'alpha_control' : 'write',
          arguments: JSON.stringify(parent ? { action: 'workspace.create', name: '星笺', task: '创建笔记应用首页；不要保存凭据 fixture-project-key。' }
            : { path: 'index.html', content: '<main>星笺笔记</main>' }) }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    for (const [type, data] of [['response.created', { response: { id: 'resp' } }], ['response.output_item.added', { item }],
      ['response.output_item.done', { item }], ['response.completed', { response: { id: 'resp', status: 'completed' } }]] as const) {
      res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...data }) + '\n\n')
    }
    res.end()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  await writeFile(join(cwd, 'config.toml'), 'model="fixture"\nmodel_provider="fixture"\n[model_providers.fixture]\nbase_url="http://127.0.0.1:' + (server.address() as AddressInfo).port + '/v1"\nwire_api="responses"\nexperimental_bearer_token="fixture-project-key"')
  await importPiConfig('codex')
  await setDefaultSource('codex')
  const { Manager } = await import('./manager')
  const { TestRunner: Runner } = await import('./runner-fixture')
  const store = new Store(join(cwd, 'db'), [])
  const runner = new Runner(store, async () => '')
  const manager = new Manager(store, runner, undefined, undefined, undefined, projectRoot)
  store.saveClientPreferences({ [replyLanguageKey(parentWorkspace)]: 'en' })
  try {
    manager.send('project-sdk', 'idea', '开始做一个独立的、名为星笺的笔记应用。', parentWorkspace, undefined, true)
    for (let n = 0; n < 300; n++) {
      const summaries = manager.list()
      if (summaries.length === 2 && summaries.every(item => item.status !== 'pending')) break
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    const parent = manager.get('project-sdk')
    assert.equal(parent.status, 'ready', parent.error)
    assert.equal(manager.list().length, 2)
    const summary = manager.list().find(item => item.projectOrigin)
    assert.ok(summary)
    const child = manager.get(summary.id)
    assert.equal(child.status, 'ready', child.error)
    assert.equal(await readFile(join(child.workspacePath!, 'index.html'), 'utf8'), '<main>星笺笔记</main>')
    assert.match(parent.messages.at(-1)!.text, /星笺 agent已经初始化/)
    assert.doesNotMatch(child.messages[0].text, /fixture-project-key/)
    assert.match(child.messages[0].text, /已隐藏凭据/)
    assert.equal(child.messages.at(-1)?.kind, 'question')
    assert.equal(child.messages.at(-1)?.text, '已写入项目首页。要查看改动吗？')
    assert.equal(parent.messages.length, 2)
    for (const request of requests) {
      assert.match(request.instructions, /使用 alpha CLI/)
      assert.ok(!request.tools.includes('query_agents'))
    }
    assert.match(requests[0].instructions, /用英语自然回复/)
    assert.ok(requests.some(item => item.instructions.includes('用用户的语言自然回复')))
    assert.equal(parent.workspacePath, parentWorkspace)
    assert.equal(child.workspacePath, join(projectRoot, '星笺'))
    assert.match(child.messages[0].text, /不要为本次交接重复创建项目/)
    assert.ok(requests.every(item => item.tools.includes('alpha_control')))
    assert.ok(requests.every(item => !/工作区 Agent，名称为|the primary agent/.test(item.instructions)))
  } finally { await manager.shutdown(); runner.cancelAll(); store.close() }
})

test('Responses keeps prior wire input, signed final messages and cache routing across turns', async t => {
  const dir = await fixtureDir(t)
  setEnv(t, { ALPHA_DATA_DIR: dir })
  const store = new Store(dir, [])
  t.after(() => store.close())
  const id = 'prefix-model'
  await writeFile(join(dir, 'pi.json'), JSON.stringify({ version: 2, defaultSource: 'codex', configs: [{
    version: 1, source: 'codex', importedModels: [{ id, efforts: [] }], key: 'fixture-key', thinkingLevel: 'off',
    model: { id, name: id, api: 'openai-responses', provider: 'openai', baseUrl: 'http://127.0.0.1:5566/test-model/v1',
      reasoning: false, input: ['text'], contextWindow: 128000, maxTokens: 4096, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
  }] }))
  const bodies: { input: { id?: string; phase?: string }[]; prompt_cache_key: string }[] = []
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)))
    const item = { type: 'message', id: 'msg_native_' + bodies.length, phase: 'final_answer', role: 'assistant',
      content: [{ type: 'output_text', text: 'answer' }] }
    const events = [{ type: 'response.output_item.added', item }, { type: 'response.output_item.done', item },
      { type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 3000, output_tokens: 1 } } }]
    return new Response(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''),
      { headers: { 'content-type': 'text/event-stream' } })
  })
  const previous: ManagerMessage[] = []
  const changes: unknown[] = []
  const live: LiveManager = { onContext: snapshot => { if (snapshot.measured) changes.push(snapshot.prefixChange) } }
  for (const user of ['one', 'two', 'three']) {
    const replyId = user + '-reply'
    const history = normalModelHistory(store, 'chat', dir, previous, () => user, [], { replyId: () => replyId })
    const answer = await liveManager.run(live, () => executeManagerTask('pi', user, dir, AbortSignal.timeout(5000), {
      chatId: 'chat', browserTools: [], desktopFactory: () => [], history,
    }))
    previous.push({ role: 'user', id: user, text: user, createdAt: '' }, { role: 'assistant', id: replyId, text: answer, createdAt: '' })
  }
  assert.ok(bodies[0].prompt_cache_key)
  assert.equal(new Set(bodies.map(item => item.prompt_cache_key)).size, 1)
  assert.equal(bodies[1].input.at(-2)?.id, 'msg_native_1')
  assert.equal(bodies[1].input.at(-2)?.phase, 'final_answer')
  assert.deepEqual(bodies[2].input.slice(0, bodies[1].input.length), bodies[1].input)
  assert.deepEqual(changes.slice(1), ['unchanged', 'unchanged'])
})
