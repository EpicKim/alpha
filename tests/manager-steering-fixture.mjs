// node tests/manager-steering-fixture.mjs (requires port 5566 to be free).
// Real Alpha, SQLite and Pi SDK with an isolated, gated Responses provider.
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const directory = await mkdtemp(join(tmpdir(), 'alpha-steering-'))
const requests = []
const gates = new Set()
const provider = createServer(async (req, res) => {
  if (req.url === '/trace') return res.end(JSON.stringify(requests))
  if (req.method === 'POST' && req.url.startsWith('/release/')) {
    gates.add(req.url.slice('/release/'.length))
    return res.end('ok')
  }
  if (req.url !== '/v1/responses') { res.writeHead(404); return res.end() }
  let body = ''
  for await (const chunk of req) body += chunk
  const payload = JSON.parse(body)
  const input = JSON.stringify(payload.input)
  const manager = payload.tools?.some(item => item.name === 'create_workflow')
  const tool = payload.tools?.find(item => item.name === 'send_message' && item.description.includes('可选目标 '))
  const finalNotice = payload.input.some(item => item.type === 'function_call_output')
  let kind, text, gate, call, extraCall
  const helpers = /subagent 验收|helper-test:/.test(input)
  const instructions = payload.instructions ?? payload.input.find(item => ['developer', 'system'].includes(item.role))?.content
  const child = JSON.stringify(instructions ?? '').includes('在同一工作区使用提供的工具。')
  const helperTask = payload.input.findLast(item => item.role === 'user')
  const helperTag = child && /helper-test:(manager|alpha|beta):(slow|fast)/.exec(JSON.stringify(helperTask?.content) ?? '')?.[0]
  const launch = (name, text, input, names, prefix) => ({ name: 'create_workflow', arguments: JSON.stringify({ workflow: {
    action: 'run_once', name, text, input, edges: [], subagents: names.map(name => ({ agent: 'pi', userAlias: name,
      agentAlias: name, reasoningEffort: 'low', prompt: `${prefix}:${name}` })),
  } }) })
  const supervisorTool = payload.tools?.find(({ name }) => ['dispatch_workflow_agents', 'submit_workflow_report'].includes(name))
  if (supervisorTool) {
    // Read this isolated turn, not earlier chat/tool text that also mentions the roles.
    const content = helperTask?.content
    const sections = (typeof content === 'string' ? content : content.find(block => block.type === 'input_text').text).split('\n\n')
    const context = JSON.parse(sections[0])
    kind = supervisorTool.name
    call = { name: kind, arguments: JSON.stringify(kind === 'dispatch_workflow_agents'
      ? { assignments: context.ready.map(id => ({ id })), ...(supervisorTool.parameters.required.includes('orderedWorkItems') && { orderedWorkItems: [] }) }
      : { outcome: 'complete', report: sections.filter(section => section.startsWith('{')).slice(1).map(section => JSON.parse(section)).filter(task => task.role).map(task => `${task.role}：${task.output || task.error || task.status}`).join('；') }) }
  } else if (helpers && manager && input.includes('subagent 验收工作流')) {
    kind = 'launch'; call = launch('subagent 验收', '开始并行验收', 'subagent 验收', ['alpha', 'beta'], 'subagent 验收角色')
  } else if (helperTag) {
    kind = 'helper'
    if (finalNotice) {
      text = helperTag + ':result'
      gate = helperTag + ':finish'
    } else {
      text = helperTag + ':reading'
      if (helperTag.endsWith('slow')) gate = helperTag
      call = { name: 'write_file', arguments: JSON.stringify({ path: 'notes.txt', content: 'fixture' }) }
    }
  } else if (helpers) {
    kind = 'delegate'
    const owner = /subagent 验收角色:(alpha|beta)/.exec(input)?.[1] || 'manager'
    if (finalNotice) text = ['slow', 'fast'].map(speed => input.includes(`helper-test:${owner}:${speed}:result`) ? `已收到 ${owner}/${speed}` : '缺少结果').join('；')
    if (text && !text.includes('缺少结果') && JSON.stringify(instructions ?? '').includes('ALPHA_REPORT_UPDATE')) text = 'ALPHA_REPORT_UPDATE\n' + text
    if (!finalNotice) [call, extraCall] = ['slow', 'fast'].map(speed => ({ name: 'spawn_agent', arguments: JSON.stringify({ task: `helper-test:${owner}:${speed}` }) }))
  } else if (manager && input.includes('edit-case:')) {
    const marker = [...input.matchAll(/edit-case:([a-z]+)/g)].at(-1)?.[1]
    kind = 'edit'; text = '编辑测试回复 ' + marker
  } else if (manager && tool && !payload.input.some(item => item.type === 'function_call_output' && JSON.stringify(item.output).includes('已收到指令'))) {
    kind = 'notify'
    const targets = JSON.parse(tool.description.split('可选目标 ')[1])
    const target = targets.find(item => item.name === '校对')
    call = { name: 'send_message', arguments: JSON.stringify({ agent_id: target.agent_id, message: '仅校对 subagent 执行定向补充' }) }
  } else if (manager && tool) {
    kind = 'receipt'; text = '已核对 subagent 接收回执'
  } else if (manager && input.includes('启动两个 subagent')) {
    kind = 'launch'; call = launch('引导验收', '已分派两个 subagent', '并行处理', ['校对', '排版'], 'subagent 执行标识')
  } else if (input.includes('subagent 执行标识')) {
    kind = input.includes('subagent 执行标识:校对') ? 'proof' : 'layout'
    gate = 'children'; text = input.includes('仅校对 subagent 执行定向补充') ? '校对已按补充要求完成' : `${kind}完成`
  } else {
    kind = 'direct'
    if (input.includes('补充二')) text = '原任务及两条补充已完成'
    else if (input.includes('补充一')) text = '第一条补充已单独处理'
    else {
      text = '原任务正在写笔记'
      call = { name: 'write_file', arguments: JSON.stringify({ path: 'notes.txt', content: 'fixture' }) }
      gate = 'direct'
    }
  }
  requests.push({ kind, model: payload.model, effort: payload.reasoning?.effort, input })
  const id = 'r' + requests.length
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  function event(type, data) {
    res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`)
  }
  function emitItem(item) {
    event('response.output_item.added', { item })
    event('response.output_item.done', { item })
  }
  const messageItem = { type: 'message', id: 'msg_' + id, role: 'assistant', content: [{ type: 'output_text', text }] }
  const toolItem = call && { type: 'function_call', id: 'fc_' + id, call_id: 'call_' + id, ...call }
  event('response.created', { response: { id } })
  // Start the tool after the text, then keep its arguments streaming while both steers queue.
  if (gate === 'direct') emitItem(messageItem)
  if (toolItem && gate === 'direct') event('response.output_item.added', { item: { ...toolItem, arguments: '' } })
  for (let i = 0; gate && !gates.has(gate) && i < 1200; i++) await delay(50)
  if (text && gate !== 'direct') emitItem(messageItem)
  if (toolItem && gate === 'direct') event('response.output_item.done', { item: toolItem })
  else if (toolItem) emitItem(toolItem)
  if (extraCall) emitItem({ type: 'function_call', id: 'fc_extra_' + id, call_id: 'call_extra_' + id, ...extraCall })
  event('response.completed', { response: { id, status: 'completed' } })
  res.end()
})
provider.listen(0, '127.0.0.1')
await once(provider, 'listening')
const port = provider.address().port
const id = 'fixture-' + port
await writeFile(join(directory, 'pi.json'), JSON.stringify({ version: 2, defaultSource: 'codex', configs: [{ version: 1, source: 'codex', key: 'fixture-local-only', thinkingLevel: 'low', importedModels: [id, id + '-next'].map(id => ({ id, efforts: ['low', 'high'] })), model: { id, name: id, api: 'openai-responses', provider: 'openai', baseUrl: `http://127.0.0.1:${port}/v1`, reasoning: true, input: ['text'], contextWindow: 128000, maxTokens: 4096, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } } }] }))
const app = spawn(process.execPath, ['--import', 'tsx', 'server/index.ts'], { env: { ...process.env, ALPHA_DATA_DIR: directory }, stdio: 'inherit' })
process.once('SIGINT', () => app.kill('SIGTERM'))
process.once('SIGTERM', () => app.kill('SIGTERM'))
await once(app, 'exit')
gates.add('children'); gates.add('direct')
provider.closeAllConnections(); provider.close()
await rm(directory, { recursive: true, force: true })
