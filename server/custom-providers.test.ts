import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { completeSimple } from '@earendil-works/pi-ai/compat'
import { seedWorkflows } from '../shared/seed.js'
import { configurePi, discoverAgents, executeAgent } from './agents.js'
import { fetchProviderModels, readCatalog, readPiConfig, refreshProviderModels, rememberImageSource, removeProvider, saveCustomProvider, setEnabledModels, setDefaultSource, setImageRoute } from './agents-config.js'
import { managerModels } from './manager-models.js'
import { parseWorkflow } from './workflow.js'

test('custom providers keep separate identities, credentials and models through edits and deletion', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'alpha-providers-'))
  const previous = process.env.ALPHA_DATA_DIR
  process.env.ALPHA_DATA_DIR = dir
  t.after(async () => {
    if (previous === undefined) delete process.env.ALPHA_DATA_DIR
    else process.env.ALPHA_DATA_DIR = previous
    await rm(dir, { recursive: true, force: true })
  })
  assert.match((await discoverAgents(false)).providerReminder ?? '', /\[配置供应商\]\(#settings\/providers\)/)
  const body = { name: 'Relay', protocol: 'openai-completions', baseUrl: 'https://relay.example/v1',
    key: 'first-secret', models: ['common', 'private-model', 'common'] }
  const first = await saveCustomProvider(body)
  const second = await saveCustomProvider({ ...body, name: 'Second', key: 'second-secret', baseUrl: 'https://second.example', protocol: 'anthropic-messages' })
  await assert.rejects(configurePi(second), /来源/)
  const discovery = await discoverAgents(false)
  assert.equal(discovery.providerReminder, undefined)
  assert.equal(discovery.selectedSource, first)
  assert.deepEqual(managerModels(discovery).models.map(model => [model.source, model.id]), [
    [first, 'common'], [first, 'private-model'], [second, 'common'], [second, 'private-model'],
  ])
  assert.doesNotMatch(JSON.stringify(discovery), /first-secret|second-secret/)
  await setEnabledModels(first, ['private-model'])
  const filtered = await discoverAgents(false)
  assert.deepEqual(filtered.configs?.find(entry => entry.source === first)?.availableModels, ['common', 'private-model'])
  assert.deepEqual(managerModels(filtered).models.filter(item => item.source === first).map(item => item.id), ['private-model'])
  assert.equal((await readPiConfig(first))?.model.id, 'private-model')
  assert.equal((await readPiConfig(first, 'common'))?.source, second)
  assert.equal((await readPiConfig(undefined, 'private-model'))?.source, first)
  assert.equal((await readPiConfig(second, 'private-model'))?.source, second)
  await assert.rejects(executeAgent({ agent: 'pi', source: first, model: 'missing', cwd: dir, prompt: 'test',
    signal: new AbortController().signal }), /未启用/)
  await assert.rejects(setEnabledModels(first, []), /至少/)
  await assert.rejects(setEnabledModels(first, ['missing']), /模型列表/)
  const base = seedWorkflows[0]
  const saved = parseWorkflow({ ...base, workspacePath: dir, subagents: base.subagents.map(node => ({ ...node, source: second })) })
  assert.ok(saved.subagents.every(node => node.source === second))
  await assert.rejects(saveCustomProvider({ ...body, models: [] }, first), /模型/)
  await assert.rejects(saveCustomProvider({ ...body, baseUrl: 'https://relay.example/?token=123' }, first), /基础地址/)
  await assert.rejects(saveCustomProvider({ ...body, key: '', baseUrl: 'https://different.example/v1' }, first), /重新填写/)
  await Promise.all([setDefaultSource(second), saveCustomProvider({ ...body, name: 'Renamed', key: '' }, first)])
  assert.equal((await readPiConfig(first))?.key, body.key)
  assert.deepEqual((await readPiConfig(first))?.enabledModels, ['private-model'])
  await setEnabledModels(first, ['common', 'private-model'])
  assert.equal((await readPiConfig(first))?.model.id, 'common')
  const active = await readPiConfig()
  assert.ok(active)
  assert.equal(active.source, second)
  const paths: string[] = []
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    paths.push(String(url))
    const headers = new Headers(init.headers)
    assert.equal(headers.get('x-api-key'), 'second-secret')
    assert.equal(headers.get('authorization'), null)
    return Response.json({ error: { type: 'invalid_request_error', message: 'offline fixture' } }, { status: 400 })
  })
  await completeSimple(active.model, { messages: [{ role: 'user', content: 'test', timestamp: 0 }] }, { apiKey: active.key })
  assert.deepEqual(paths.map(url => new URL(url).origin + new URL(url).pathname), ['https://second.example/v1/messages'])
  await saveCustomProvider({ ...body, key: 'rotated-secret', protocol: 'openai-responses' }, first)
  assert.equal((await readPiConfig(first))?.model.api, 'openai-responses')
  const file = join(dir, 'pi.json')
  assert.doesNotMatch(await readFile(file, 'utf8'), /first-secret/)
  if (process.platform !== 'win32') assert.equal((await stat(file)).mode & 0o777, 0o600)
  await rememberImageSource(first)
  await setImageRoute({ source: first, model: 'fixture-image' })
  await removeProvider(second)
  assert.deepEqual((await readCatalog()).imageRoute, { source: first, model: 'fixture-image' })
  assert.equal((await readPiConfig())?.source, first)
  await assert.rejects(readPiConfig(second), /先导入/)
  await removeProvider(first)
  const catalog = JSON.parse(await readFile(file, 'utf8'))
  assert.equal(catalog.imageRoute, undefined)
  assert.equal(catalog.imageHeld, undefined)
  assert.equal(await readPiConfig(), null)
  await assert.rejects(removeProvider(first), /不存在/)
})

test('refreshing a custom provider replaces its supported models and retains valid selections', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'alpha-model-refresh-'))
  const previousDir = process.env.ALPHA_DATA_DIR
  process.env.ALPHA_DATA_DIR = dir
  t.after(async () => {
    if (previousDir === undefined) delete process.env.ALPHA_DATA_DIR
    else process.env.ALPHA_DATA_DIR = previousDir
    await rm(dir, { recursive: true, force: true })
  })
  let models = [{ id: 'old' }, { id: 'keep' }]
  t.mock.method(globalThis, 'fetch', async () => Response.json({ data: models }))
  const source = await saveCustomProvider({ name: 'Relay', protocol: 'openai-responses', baseUrl: 'https://relay.invalid/v1', key: 'fixture', models: ['old', 'keep'] })
  await setEnabledModels(source, ['keep'])
  models = [{ id: 'keep' }, { id: 'new' }]
  await refreshProviderModels(source)
  const updated = await readPiConfig(source)
  assert.deepEqual(updated?.importedModels.map(model => model.id), ['keep', 'new'])
  assert.deepEqual(updated?.enabledModels, ['keep'])
  assert.equal(updated?.model.id, 'keep')
  models = Array.from({ length: 257 }, (_, index) => ({ id: 'model-' + index }))
  await assert.rejects(refreshProviderModels(source), /超过 256/)
  assert.deepEqual((await readPiConfig(source))?.importedModels.map(model => model.id), ['keep', 'new'])
})

test('refreshing a provider rejects a concurrent configuration change', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'alpha-model-refresh-race-'))
  const previousDir = process.env.ALPHA_DATA_DIR
  process.env.ALPHA_DATA_DIR = dir
  t.after(async () => {
    if (previousDir === undefined) delete process.env.ALPHA_DATA_DIR
    else process.env.ALPHA_DATA_DIR = previousDir
    await rm(dir, { recursive: true, force: true })
  })
  let refreshStarted = false
  let releaseRefresh!: () => void
  const refreshGate = new Promise<void>(resolve => { releaseRefresh = resolve })
  let calls = 0
  t.mock.method(globalThis, 'fetch', async (url: URL) => {
    // Capability probes during the initial save are not model list refreshes.
    if (url.searchParams.has('client_version')) return Response.json({ models: [] })
    calls++
    if (calls === 2) {
      refreshStarted = true
      await refreshGate
      return Response.json({ data: [{ id: 'refreshed' }] })
    }
    return Response.json({ data: [{ id: 'initial' }] })
  })
  const source = await saveCustomProvider({ name: 'Relay', protocol: 'openai-responses', baseUrl: 'https://relay.invalid/v1', key: 'fixture', models: ['initial'] })
  const refresh = refreshProviderModels(source)
  while (!refreshStarted) await new Promise(resolve => setTimeout(resolve, 0))
  await saveCustomProvider({ name: 'Changed', protocol: 'openai-responses', baseUrl: 'https://changed.invalid/v1', key: 'changed-fixture', models: ['changed'] }, source)
  releaseRefresh()
  await assert.rejects(refresh, /配置已变化/)
  assert.equal((await readPiConfig(source))?.model.id, 'changed')
})

test('model discovery uses provider auth, follows Anthropic cursors and keeps saved credentials on their origin', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'alpha-model-lookup-'))
  const previousDir = process.env.ALPHA_DATA_DIR
  process.env.ALPHA_DATA_DIR = dir
  t.after(async () => {
    if (previousDir === undefined) delete process.env.ALPHA_DATA_DIR
    else process.env.ALPHA_DATA_DIR = previousDir
    await rm(dir, { recursive: true, force: true })
  })
  const draft = { name: 'Test', baseUrl: 'https://example.invalid/proxy', protocol: 'anthropic-messages', key: 'fixture', models: ['a'] }
  const source = await saveCustomProvider(draft)
  const calls: string[] = []
  const mock = t.mock.method(globalThis, 'fetch', async (url: URL, init: RequestInit) => {
    calls.push(url.href)
    assert.equal(init.redirect, 'error')
    const headers = new Headers(init.headers)
    if (url.pathname.endsWith('/v1/models')) {
      assert.equal(headers.get('authorization'), null)
      assert.equal(headers.get('x-api-key'), 'fixture')
      assert.ok(headers.get('anthropic-version'))
      return Response.json(url.searchParams.has('after_id') ? { data: [{ id: 'b' }] } :
        { data: [{ id: 'a', context_length: 48000 }], has_more: true, last_id: 'a' })
    }
    assert.equal(headers.get('authorization'), 'Bearer fixture')
    assert.equal(headers.get('x-api-key'), null)
    return Response.json({ data: [{ id: 'b' }, { id: 'b' }, { id: null }] })
  })
  assert.deepEqual(await fetchProviderModels({ ...draft, key: '', source }), { models: ['a', 'b'], truncated: false })
  assert.deepEqual(await fetchProviderModels({ ...draft, protocol: 'openai-responses' }), { models: ['b'], truncated: false })
  assert.deepEqual(calls, ['https://example.invalid/proxy/v1/models?limit=256',
    'https://example.invalid/proxy/v1/models?limit=256&after_id=a', 'https://example.invalid/proxy/models'])
  await assert.rejects(fetchProviderModels({ ...draft, baseUrl: 'https://other.invalid', key: '', source }), /重新填写/)
  assert.equal(calls.length, 3)
  await saveCustomProvider({ ...draft, key: '' }, source)
  assert.equal((await readPiConfig(source))?.model.contextWindow, 48000)
  mock.mock.mockImplementation(async () => Response.json({ data: [
    { id: 'artist', supported_endpoints: ['/v1/images/generations'] },
    { id: 'vendor/gpt-image-2' }, { id: 'vision-chat' },
    { id: 'gpt-image-3', supported_endpoints: ['/chat/completions'] },
  ] }))
  assert.deepEqual(await fetchProviderModels({ ...draft, protocol: 'openai-responses', kind: 'image' }),
    { models: ['artist', 'vendor/gpt-image-2'], truncated: false })
  mock.mock.mockImplementation(async () => new Response('private upstream error', { status: 401 }))
  await assert.rejects(fetchProviderModels(draft), /HTTP 401/)
  assert.deepEqual((await readPiConfig(source))?.importedModels.map(model => model.id), ['a'])
})

test('image input overrides are per provider and model, and auto removes the override', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'alpha-image-overrides-'))
  const previous = process.env.ALPHA_DATA_DIR
  process.env.ALPHA_DATA_DIR = dir
  t.after(async () => {
    if (previous === undefined) delete process.env.ALPHA_DATA_DIR
    else process.env.ALPHA_DATA_DIR = previous
    await rm(dir, { recursive: true, force: true })
  })
  t.mock.method(globalThis, 'fetch', async () => Response.json({ data: [] }))
  const draft = { name: 'Relay', protocol: 'openai-responses', baseUrl: 'https://relay.invalid/v1', key: 'fixture', models: ['first', 'second'] }
  const source = await saveCustomProvider(draft)
  const other = await saveCustomProvider(draft)
  const overrides = { first: 'no', second: 'yes' }
  await setEnabledModels(source, undefined, overrides)
  assert.equal((await readPiConfig(source))?.enabledModels, undefined, 'vision-only changes preserve unrestricted selection')
  await setEnabledModels(source, ['first'], overrides)
  assert.deepEqual((await discoverAgents(false)).configs?.find(p => p.source === source)?.imageInputOverrides, overrides)
  assert.equal((await readPiConfig(other))?.imageInputOverrides, undefined)
  await setEnabledModels(source, draft.models)
  assert.deepEqual((await readPiConfig(source))?.imageInputOverrides, overrides)
  for (const invalid of [null, [], { first: 'sometimes' }, { missing: 'yes' }]) {
    await assert.rejects(setEnabledModels(source, ['second'], invalid), /图片输入|模型列表/)
    assert.deepEqual((await readPiConfig(source))?.enabledModels, draft.models)
  }
  await saveCustomProvider({ ...draft, models: ['first'] }, source)
  assert.deepEqual((await readPiConfig(source))?.imageInputOverrides, { first: 'no' })
  await setEnabledModels(source, ['first'], {})
  assert.equal((await readPiConfig(source))?.imageInputOverrides, undefined)
})
