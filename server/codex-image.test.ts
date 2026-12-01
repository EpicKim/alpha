import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { importPiConfig } from './agents-config.js'
import { drawCodexImage } from './codex-image.js'

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'alpha-codex-image-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  for (const [key, value] of Object.entries({ ALPHA_DATA_DIR: dir, CODEX_HOME: dir, OPENAI_BASE_URL: 'https://relay.invalid' })) {
    const old = process.env[key]
    process.env[key] = value
    t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old })
  }
  async function signIn(account: string, signature: string) {
    const claims = { 'https://api.openai.com/auth': { chatgpt_account_id: account } }
    const token = `e30.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.${signature}`
    await writeFile(join(dir, 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: token } }))
    return token
  }
  await signIn('fixture-account', 'original')
  await importPiConfig('codex')
  return { dir, signIn }
}

const signal = new AbortController().signal

test('generation and reference edits use the current imported Codex session and official JSON protocol', async t => {
  const { signIn } = await fixture(t)
  const token = await signIn('fixture-account', 'renewed')
  const bytes = Buffer.from([1, 2, 3, 255])
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ data: [{ b64_json: bytes.toString('base64') }] }))
  const ids = new Set<string>()
  for (const reference of [undefined, { bytes, mime: 'image/webp' }]) {
    assert.deepEqual(await drawCodexImage('draw', reference, signal), bytes)
    const [url, init] = fetch.mock.calls.at(-1)!.arguments as unknown as [string, RequestInit]
    assert.equal(url, 'https://chatgpt.com/backend-api/codex/images/' + (reference ? 'edits' : 'generations'))
    assert.equal(init.method, 'POST')
    assert.equal(init.signal, signal)
    assert.equal(init.redirect, 'error')
    assert.deepEqual(JSON.parse(String(init.body)), { model: 'gpt-image-2', prompt: 'draw', n: 1,
      ...(reference && { images: [{ image_url: 'data:image/webp;base64,AQID/w==' }] }) })
    const headers = new Headers(init.headers)
    assert.equal(headers.get('authorization'), `Bearer ${token}`)
    assert.equal(headers.get('chatgpt-account-id'), 'fixture-account')
    assert.equal(headers.get('accept'), 'application/json')
    assert.equal(headers.get('content-type'), 'application/json')
    for (const name of ['x-codex-imagegen-request-id', 'x-codex-image-turn-id']) {
      const id = headers.get(name) ?? ''
      assert.match(id, /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/)
      ids.add(id)
    }
  }
  assert.equal(ids.size, 4)
  await signIn('switched-account', 'switched')
  await assert.rejects(drawCodexImage('draw', undefined, signal), /账号已切换/)
  assert.equal(fetch.mock.callCount(), 2)
})

test('API key configurations cannot use the subscription image endpoint', async t => {
  const { dir } = await fixture(t)
  await writeFile(join(dir, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'fixture-key' }))
  await importPiConfig('codex')
  const fetch = t.mock.method(globalThis, 'fetch', () => assert.fail('unexpected request'))
  await assert.rejects(drawCodexImage('draw', undefined, signal), /订阅账号/)
  assert.equal(fetch.mock.callCount(), 0)
})

test('upstream bodies and network errors stay private, and malformed responses fail closed', async t => {
  await fixture(t)
  const secret = 'private-upstream-value'
  const fetch = t.mock.method(globalThis, 'fetch', async (): Promise<Response> => { throw new Error(secret) })
  const draw = () => drawCodexImage('draw', undefined, signal)
  await assert.rejects(draw, { message: '无法连接 Codex 生图接口。' })
  for (const [response, message] of [
    [new Response(secret, { status: 403 }), 'Codex 生图接口返回 HTTP 403。'],
    [new Response(secret), 'Codex 生图响应不是有效的 JSON。'],
    [Response.json({ data: [{ url: 'https://other.invalid/private' }] }), 'Codex 生图接口须返回有效的 data[0].b64_json。'],
    [Response.json({ data: [{ b64_json: '!!!!' }] }), 'Codex 生图接口须返回有效的 data[0].b64_json。'],
  ] as const) {
    fetch.mock.mockImplementation(async () => response)
    await assert.rejects(draw, { message })
  }
})

test('oversized declared or streamed responses are cancelled', async t => {
  await fixture(t)
  const block = new Uint8Array(1024 * 1024)
  for (const declared of [true, false]) {
    let cancelled = false
    let pulls = 0
    const body = new ReadableStream({ pull(controller) {
      assert.ok(++pulls < 48)
      controller.enqueue(block)
    }, cancel() { cancelled = true } })
    const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(body, { headers: declared ? { 'content-length': String(100 * block.length) } : {} }))
    await assert.rejects(drawCodexImage('draw', undefined, signal), /超过大小限制/)
    assert.ok(cancelled)
    fetch.mock.restore()
  }
})
