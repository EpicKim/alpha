// node tests/file-access-fixture.mjs (debug port 5566)
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = await realpath(await mkdtemp(join(tmpdir(), 'alpha-file-access-')))
const cwd = join(dir, 'workspace'), target = join(dir, 'Administrator', '.agents', 'skills')
await mkdir(cwd)
await mkdir(target, { recursive: true })
await writeFile(join(cwd, 'inside-marker'), 'inside-marker')
await writeFile(join(target, 'outside-marker'), 'outside-marker')
const provider = createServer(async (req, res) => {
  if (req.url === '/fixture') return res.end(JSON.stringify({ cwd, target: join(target, 'outside-marker') }))
  if (req.url !== '/v1/responses') { res.writeHead(404); return res.end() }
  let raw = ''
  for await (const chunk of req) raw += chunk
  const body = JSON.parse(raw)
  const turn = body.input.slice(body.input.findLastIndex(item => item.role === 'user'))
  const output = turn.findLast(item => item.type === 'function_call_output')
  const id = randomUUID()
  const text = output && JSON.stringify(output.output)
  const inside = JSON.stringify(turn[0])?.includes('当前目录')
  const item = text ? { type: 'message', role: 'assistant', id: 'msg_' + id, content: [{ type: 'output_text', text }] } : {
    type: 'function_call', id: 'fc_' + id, call_id: 'call_' + id, name: 'read_file', arguments: JSON.stringify({ path: inside ? 'inside-marker' : join(target, 'outside-marker') }),
  }
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  function event(type, fields) { res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`) }
  event('response.created', { response: { id } })
  event('response.output_item.added', { item })
  event('response.output_item.done', { item })
  event('response.completed', { response: { id, status: 'completed' } })
  res.end()
})
provider.listen(0, '127.0.0.1')
await once(provider, 'listening')
const port = provider.address().port
const id = 'file-access-' + port
await writeFile(join(dir, 'pi.json'), JSON.stringify({ version: 2, defaultSource: 'codex', configs: [{ version: 1, source: 'codex', importedModels: [], key: 'fixture-key', thinkingLevel: 'off', model: { id, name: id, api: 'openai-responses', provider: 'openai', baseUrl: `http://127.0.0.1:${port}/v1`, reasoning: false, input: ['text'], contextWindow: 128000, maxTokens: 4096, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } } }] }))
const app = spawn(process.execPath, ['--import', 'tsx', 'server/index.ts'], { stdio: 'inherit', env: { ...process.env, HOME: dir, USERPROFILE: dir, ALPHA_DATA_DIR: dir, PI_CODING_AGENT_DIR: dir } })
process.once('SIGINT', () => app.kill('SIGTERM'))
process.once('SIGTERM', () => app.kill('SIGTERM'))
try { await once(app, 'exit') } finally {
  provider.closeAllConnections(); provider.close()
  await rm(dir, { recursive: true, force: true })
}
