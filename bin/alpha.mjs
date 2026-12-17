#!/usr/bin/env node
import { parseArgs, stripVTControlCharacters } from 'node:util'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { realpathSync, statSync } from 'node:fs'
import { basename, join } from 'node:path'

const usage = `用法
  alpha status [--json]
  alpha agents [list] [--json]
  alpha agent <id> [--git] [--json]
  alpha create <name> [--json]
  alpha query <name> [--git] [--json]
  alpha chats [list] [--json]
  alpha chat <agent-name> <chat-id> [--json]
  alpha send <chat-id> <message> [--workspace <path>] [--workflow <id>] [--json]
  alpha pause <chat-id> [--run <run-id>] [--json]
  alpha resume <chat-id> [--run <run-id>] [--json]
  alpha workflows [--json]
  alpha workflow <id> [--json]
  alpha run <workflow-id> [message] [--workspace <path>] [--json]
  alpha runs [--json]
  alpha cancel <run-id> [--json]
  alpha schedules [--json]
  alpha schedule <id> [--json]
  alpha settings [--json]
  alpha setting <key> [value] [--json]

项目名称对应主目录下的文件夹，例如 alpha create tanfu 创建 ~/tanfu，
alpha query tanfu 只查询已有的 ~/tanfu，不会创建项目。

默认连接 http://127.0.0.1:5566，可用 ALPHA_URL 指定本机服务地址。`
const states = { idle: '空闲', running: '执行中', waiting: '等待处理', paused: '已暂停', error: '出错', ready: '就绪', pending: '处理中' }
const clean = value => stripVTControlCharacters(String(value ?? '')).replace(/[\x00-\x1f\x7f-\x9f]/g, ' ').trim()
const idPattern = /^[A-Za-z0-9_-]{1,128}$/
const projectNamePattern = /^(?![. ]$)[^<>:"/\\|?*\x00-\x1f]{1,80}$/
const assertId = (value, label) => { if (!idPattern.test(value ?? '')) throw Error(`${label}无效。\n\n${usage}`); return value }
const projectPath = value => {
  if (!projectNamePattern.test(value ?? '') || value === '.' || value === '..' || value.endsWith('.') || value.endsWith(' ')) throw Error(`项目名称无效。\n\n${usage}`)
  return join(homedir(), value)
}
const existingProjectPath = value => {
  const path = projectPath(value)
  try { if (!statSync(path).isDirectory()) throw Error() } catch { throw Error(`项目不存在：${path}`) }
  return realpathSync.native(path)
}
const formatAgent = agent => [agent.id, agent.name, states[agent.status] ?? agent.status, agent.currentTask || agent.title, agent.unreadCount ? `${agent.unreadCount} 个会话未读` : '', agent.waitingCount ? `${agent.waitingCount} 项待处理` : ''].filter(Boolean).map(clean).join('  ')
const formatChat = chat => [chat.id, chat.title, states[chat.status] ?? chat.status, chat.preview, chat.updatedAt].filter(Boolean).map(clean).join('  ')
const formatRun = run => [run.id, run.workflowName, states[run.status] ?? run.status, run.finishedAt ?? run.startedAt].filter(Boolean).map(clean).join('  ')
const formatSchedule = schedule => [schedule.id, schedule.name, schedule.paused ? '已暂停' : '运行中', schedule.nextRunAt ?? schedule.cron].filter(Boolean).map(clean).join('  ')
function formatAgentDetail(agent) {
  const lines = [formatAgent(agent), `工作区  ${clean(agent.workspacePath)}`, `更新于  ${clean(agent.updatedAt)}`]
  for (const wait of agent.waiting ?? []) lines.push(`待处理  [${clean(wait.chatId)}] ${clean(wait.text)}`)
  lines.push(`最近结果  ${agent.latestResult ? `[${clean(agent.latestResult.chatId)}] ${clean(agent.latestResult.text)}` : '暂无'}`)
  if (agent.git?.state === 'repository') lines.push(`Git  ${clean(agent.git.branch ?? agent.git.head)}  已暂存 ${agent.git.staged}  未暂存 ${agent.git.unstaged}  未跟踪 ${agent.git.untracked}`)
  else if (agent.git) lines.push(agent.git.state === 'not_repository' ? 'Git  非 Git 仓库' : 'Git  无法读取仓库')
  return lines.join('\n')
}
function print(data, formatter, json) {
  if (json) console.log(JSON.stringify(data))
  else if (Array.isArray(data)) console.log(data.map(formatter).join('\n') || '暂无')
  else if (formatter) console.log(formatter(data))
  else if (typeof data === 'string') console.log(data)
  else console.log(JSON.stringify(data, null, 2))
}
function client() {
  const base = new URL(process.env.ALPHA_URL ?? 'http://127.0.0.1:5566')
  if (base.protocol !== 'http:' || !['localhost', '127.0.0.1', '[::1]'].includes(base.hostname) || base.pathname !== '/' || base.username || base.password || base.search || base.hash) throw Error('ALPHA_URL 需要指定本机 HTTP 服务地址。')
  return async (path, method = 'GET', body) => {
    const response = await fetch(new URL('/api' + path, base), { method, redirect: 'error', signal: AbortSignal.timeout(20000), headers: body === undefined ? undefined : { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) }).catch(() => { throw Error(`无法连接 Alpha 服务 ${base.origin}`) })
    const data = await response.json().catch(() => { throw Error(`Alpha 服务返回了无效的 JSON（HTTP ${response.status}）。`) })
    if (!response.ok) throw Error(`HTTP ${response.status}  ${clean(data?.error ?? response.statusText)}`)
    return data
  }
}
async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { json: { type: 'boolean' }, git: { type: 'boolean' }, help: { type: 'boolean', short: 'h' }, workspace: { type: 'string' }, workflow: { type: 'string' }, run: { type: 'string' }, request: { type: 'string' }, minimal: { type: 'boolean' } } })
  const [command, first, ...rest] = positionals
  if (values.help || !command) return console.log(usage)
  const request = client(), json = !!values.json
  if (command === 'status') { if (first || rest.length) throw Error(usage); const [a, c, r] = await Promise.all([request('/manager/agents'), request('/manager/chats'), request('/runs')]); return print({ agents: a.agents.length, chats: c.length, runs: r.length }, d => `Agent  ${d.agents}\n会话  ${d.chats}\n运行  ${d.runs}`, json) }
  if (command === 'agents') {
    if ((first && first !== 'list') || rest.length || values.git) throw Error(usage)
    const [projects, chats] = await Promise.all([request('/manager/agents'), request('/manager/chats')])
    const managerChats = chats.filter(chat => !chat.workspacePath)
    const latest = managerChats[0]
    const manager = latest ? { id: 'alpha', name: '小A', title: latest.title, updatedAt: latest.updatedAt, status: latest.status, sessionCount: managerChats.length } : null
    const data = { agents: manager ? [manager, ...projects.agents] : projects.agents }
    return print(data, value => value.agents.map(formatAgent).join('\n') || '暂无 Agent', json)
  }
  if (command === 'agent') {
    const id = assertId(first, 'Agent ID')
    if (rest.length) throw Error(usage)
    if (id === 'alpha') {
      const chats = (await request('/manager/chats')).filter(chat => !chat.workspacePath)
      if (!chats.length) throw Error('找不到小 A Agent。')
      const latest = chats[0]
      return print({ id, name: '小A', title: latest.title, updatedAt: latest.updatedAt, status: latest.status, sessionCount: chats.length, chats }, formatAgentDetail, json)
    }
    const data = await request(`/manager/agents/${id}${values.git ? '?include=git' : ''}`)
    return print(data, formatAgentDetail, json)
  }
  if (command === 'create') { if (!first || rest.length || values.git) throw Error(usage); return print(await request('/workspaces/create', 'POST', { name: first }), data => clean(data.workspacePath), json) }
  if (command === 'query') {
    if (!first || rest.length) throw Error(usage)
    const workspacePath = existingProjectPath(first)
    const [projects, chats] = await Promise.all([request('/manager/agents'), request('/manager/chats')])
    const matches = projects.agents.filter(agent => agent.workspacePath === workspacePath)
    if (!matches.length) throw Error(`项目尚未有 Agent：${workspacePath}`)
    const details = await Promise.all(matches.map(agent => request(`/manager/agents/${assertId(agent.id, 'Agent ID')}${values.git ? '?include=git' : ''}`)))
    const projectChats = chats.filter(chat => chat.workspacePath === workspacePath)
    return print(details.length === 1 ? { ...details[0], chats: projectChats } : { workspacePath, agents: details, chats: projectChats }, formatAgentDetail, json)
  }
  if (command === 'chats') { if ((first && first !== 'list') || rest.length) throw Error(usage); return print(await request('/manager/chats'), formatChat, json) }
  if (command === 'chat') {
    if (!first || rest.length > 1) throw Error(usage)
    const agentName = rest.length ? first : undefined
    const id = assertId(rest.length ? rest[0] : first, '会话 ID')
    const chats = agentName ? await request('/manager/chats') : undefined
    const chat = chats?.find(item => item.id === id)
    if (agentName && (!chat || (agentName === 'alpha' || agentName === '小A' ? chat.workspacePath : basename(chat.workspacePath ?? '') !== agentName))) throw Error(`会话不属于 Agent：${agentName}`)
    return print(await request(`/manager/chats/${id}`), data => data.messages?.map(message => `${message.role === 'user' ? '用户' : 'Alpha'}  ${clean(message.text)}`).join('\n') || formatChat(data), json)
  }
  if (command === 'send') { const id = assertId(first, '会话 ID'), text = rest.join(' '); if (!text) throw Error('消息不能为空。'); return print(await request(`/manager/chats/${id}/messages`, 'POST', { requestId: values.request ?? randomUUID(), text, ...(values.workspace !== undefined && { workspacePath: values.workspace }), ...(values.workflow !== undefined && { workflowId: assertId(values.workflow, '工作流 ID') }), ...(values.minimal && { minimalMode: true }) }), formatChat, json) }
  if (command === 'pause' || command === 'resume') { const id = assertId(first, '会话 ID'); if (rest.length || values.workflow) throw Error(usage); return print(await request(`/manager/chats/${id}/${command}`, 'POST', values.run ? { runId: assertId(values.run, '运行 ID') } : {}), formatChat, json) }
  if (command === 'workflows') { if (first || rest.length) throw Error(usage); return print(await request('/workflows'), w => `${w.id}  ${clean(w.name)}  ${w.subagents?.length ?? 0} 个 subagent`, json) }
  if (command === 'workflow') { const id = assertId(first, '工作流 ID'); if (rest.length) throw Error(usage); return print(await request(`/workflows/${id}`), w => `${w.id}  ${clean(w.name)}\n${clean(w.description)}`, json) }
  if (command === 'run') { const id = assertId(first, '工作流 ID'); if (values.workflow || values.run) throw Error(usage); return print(await request(`/workflows/${id}/runs`, 'POST', { input: rest.join(' '), ...(values.workspace !== undefined && { workspacePath: values.workspace }) }), formatRun, json) }
  if (command === 'runs') { if (first || rest.length) throw Error(usage); return print(await request('/runs'), formatRun, json) }
  if (command === 'cancel') { const id = assertId(first, '运行 ID'); if (rest.length) throw Error(usage); return print(await request(`/runs/${id}/cancel`, 'POST', {}), formatRun, json) }
  if (command === 'schedules') { if (first || rest.length) throw Error(usage); return print(await request('/schedules'), formatSchedule, json) }
  if (command === 'schedule') { const id = assertId(first, '计划任务 ID'); if (rest.length) throw Error(usage); return print(await request(`/schedules/${id}`), formatSchedule, json) }
  if (command === 'settings') { if (first || rest.length) throw Error(usage); return print(await request('/client-preferences'), data => Object.entries(data).map(([key, value]) => `${key}  ${clean(value)}`).join('\n'), json) }
  if (command === 'setting') { if (!first?.startsWith('alpha.') || rest.length > 1) throw Error(usage); if (!rest.length) return print(await request('/client-preferences'), data => `${first}  ${clean(data[first] ?? '')}`, json); return print(await request('/client-preferences', 'POST', { values: { [first]: rest[0] } }), data => `${first}  ${clean(data[first] ?? rest[0])}`, json) }
  throw Error(usage)
}
main().catch(error => { console.error(error.message); process.exitCode = 1 })
