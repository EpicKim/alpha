#!/usr/bin/env node
import { parseArgs, stripVTControlCharacters } from 'node:util'

const usage = `alpha agents [--json]
alpha agent <id> [--git] [--json]

默认查询 http://127.0.0.1:5566，可用 ALPHA_URL 指定本机服务地址。`
const states = { idle: '空闲', running: '执行中', waiting: '等待处理', paused: '已暂停', error: '出错' }
const clean = value => stripVTControlCharacters(String(value)).replace(/[\x00-\x1f\x7f-\x9f]/g, ' ').trim()
function format(agent) {
  return [agent.id, agent.name, states[agent.status], agent.currentTask || agent.title, agent.unreadCount ? `${agent.unreadCount} 个会话未读` : '', agent.waitingCount ? `${agent.waitingCount} 项待处理` : ''].filter(Boolean).map(clean).join('  ')
}
function detail(agent) {
  const lines = [format(agent), `工作区  ${clean(agent.workspacePath)}`, `更新于  ${clean(agent.updatedAt)}`]
  for (const wait of agent.waiting) lines.push(`待处理  [${clean(wait.chatId)}] ${clean(wait.text)}`)
  lines.push(`最近结果  ${agent.latestResult ? `[${clean(agent.latestResult.chatId)}] ${clean(agent.latestResult.text)}` : '暂无'}`)
  const git = agent.git
  if (git?.state === 'repository') {
    lines.push(`Git  ${clean(git.branch ?? git.head)}  已暂存 ${git.staged}  未暂存 ${git.unstaged}  未跟踪 ${git.untracked}`)
    if (git.upstream) lines.push(`上游  ${clean(git.upstream)}  领先 ${git.ahead ?? '未知'}  落后 ${git.behind ?? '未知'}`)
  } else if (git) lines.push(git.state === 'not_repository' ? 'Git  非 Git 仓库' : 'Git  无法读取仓库')
  return lines.join('\n')
}
async function main() {
  const { values, positionals: [command, id, ...rest] } = parseArgs({ allowPositionals: true,
    options: { json: { type: 'boolean' }, git: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } } })
  if (values.help) return console.log(usage)
  const list = command === 'agents'
  if (rest.length || (list ? id !== undefined || values.git : command !== 'agent' || !/^[A-Za-z0-9_-]{1,128}$/.test(id ?? ''))) throw Error(usage)
  const url = new URL(process.env.ALPHA_URL ?? 'http://127.0.0.1:5566')
  if (url.protocol !== 'http:' || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) || url.pathname !== '/' || url.username || url.password || url.search || url.hash) throw Error('ALPHA_URL 需要指定本机 HTTP 服务地址。')
  url.pathname = '/api/manager/agents' + (list ? '' : '/' + id)
  if (values.git) url.searchParams.set('include', 'git')
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(20000) }).catch(() => {
    throw Error(`无法连接 Alpha 服务 ${url.origin}`)
  })
  const data = await response.json().catch(() => { throw Error(`Alpha 服务返回了无效的 JSON（HTTP ${response.status}）。`) })
  if (!response.ok) throw Error(`HTTP ${response.status}  ${clean(data?.error ?? response.statusText)}`)
  console.log(values.json ? JSON.stringify(data) : list ? data.agents.map(format).join('\n') || '暂无项目 Agent' : detail(data))
}
main().catch(error => { console.error(error.message); process.exitCode = 1 })
