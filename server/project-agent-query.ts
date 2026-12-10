import { managerCallPreview } from './agent-progress'
import { fileLabels, type FileQuestion } from '../shared/file-access'
import { runSummaryText } from '../shared/run-summary'
import { workspaceAgentName, workspaceKey } from '../shared/workspace'
import { fileQuestions } from './file-access'
import { projectGitSummary } from './git-changes'
import { HttpError } from './http'
import type { Store } from './store'

type AgentRow = ReturnType<Store['projectAgentRows']>[number]
type Wait = { kind: 'approval' | 'question' | 'workflow_save'; text: string; runId?: string; subagentId?: string }

function approval(question: FileQuestion): Wait {
  return { kind: 'approval', text: '等待授权' + fileLabels[question.operation] }
}

function questionPreview(text: string) {
  return text.length <= 500 ? text : text.slice(0, 249) + '…' + text.slice(-250)
}

function waits(store: Store, agent: AgentRow): Wait[] {
  const items: Wait[] = []
  if (agent.status === 'pending') {
    for (const q of fileQuestions(agent.id)) if (q.requestId === agent.requestId) items.push(approval(q))
  }
  if ((agent.status === 'ready' || (agent.status === 'paused' && !agent.managerPaused)) && agent.question) {
    items.push({ kind: 'question', text: questionPreview(agent.question) })
  }
  for (const run of agent.runs) {
    if (run.status === 'running' || run.status === 'waiting') {
      for (const q of fileQuestions('run:' + run.id)) items.push({ ...approval(q), runId: run.id, subagentId: q.requestId })
      for (const node of store.run(run.id).subagents) {
        if (node.status !== 'waiting') continue
        for (const q of node.questions ?? []) if (q.answer === undefined) {
          items.push({ kind: 'question', text: questionPreview(q.question), runId: run.id, subagentId: node.subagentId })
        }
      }
    } else if (run.finishedAt && run.savePending) {
      items.push({ kind: 'workflow_save', text: '等待决定是否保存工作流', runId: run.id })
    }
  }
  return items
}

function status(agent: AgentRow, waiting: Wait[]) {
  if (waiting.some(item => item.kind !== 'workflow_save')) return 'waiting'
  if (agent.status === 'pending' || agent.runs.some(run => run.status === 'running' || run.status === 'queued')) return 'running'
  if (agent.runs.some(run => run.status === 'waiting')) return 'waiting'
  if (agent.managerPaused || agent.runs.some(run => run.status === 'paused')) return 'paused'
  if (agent.status === 'error') return 'error'
  return waiting.length ? 'waiting' : 'idle'
}

function summary(agent: AgentRow, waiting: Wait[]) {
  const { id, title, workspacePath, updatedAt } = agent
  return { id, name: workspaceAgentName(workspacePath), title, workspacePath, updatedAt, status: status(agent, waiting), waitingCount: waiting.length }
}

function latestResult(store: Store, agent: AgentRow) {
  const chat = store.chat(agent.id)!
  // Pausing checkpoints the live reply as text and clears activeAssistantId.
  const messages = agent.managerPaused ? chat.messages.slice(0, chat.messages.findLastIndex(message => message.role === 'user')) : chat.messages
  const reply = messages.findLast(m => m.role === 'assistant' && m.id !== chat.activeAssistantId && m.kind !== 'question' && !m.runId && m.text.trim())
  const failed = chat.status === 'error' && chat.error
  const replyAt = reply?.deliveredAt ?? reply?.createdAt
  const messageAt = failed ? chat.updatedAt : replyAt
  const lastRun = agent.runs.reduce<AgentRow['runs'][number] | undefined>((last, run) =>
    run.finishedAt && run.finishedAt >= (last?.finishedAt ?? '') ? run : last, undefined)
  if (lastRun?.finishedAt && lastRun.finishedAt >= (messageAt ?? '')) {
    return { kind: 'workflow', chatId: chat.id, runId: lastRun.id, status: lastRun.status, at: lastRun.finishedAt, text: (chat.messages.find(m => m.runId === lastRun.id)?.workflowResult ?? runSummaryText(store.run(lastRun.id))).slice(0, 1000) }
  }
  if (failed) return { kind: 'error', chatId: chat.id, at: chat.updatedAt, text: failed.slice(0, 1000) }
  return reply && replyAt !== undefined ? { kind: 'reply', chatId: chat.id, messageId: reply.id, at: replyAt, text: reply.text.trim().slice(0, 1000) } : null
}

export async function projectAgentQuery(store: Store, method: string | undefined, url: URL) {
  if (method !== 'GET') throw new HttpError(405, '此查询仅支持 GET。')
  const match = /^\/api\/manager\/agents(?:\/([A-Za-z0-9_-]{1,128}))?$/.exec(url.pathname)
  if (!match) throw new HttpError(404, '接口不存在。')
  const id = match[1]
  for (const [key, value] of url.searchParams) {
    if (!id || key !== 'include' || value !== 'git' || url.searchParams.getAll(key).length !== 1) throw new HttpError(400, '仅支持在 Agent 详情中指定 include=git。')
  }
  return queryProjectAgents(store, id, url.searchParams.has('include'))
}

export async function queryProjectAgents(store: Store, id?: string, includeGit = false, chatId?: string, offset = 0) {
  const projects = new Map<string, AgentRow[]>()
  for (const row of store.projectAgentRows()) {
    const key = workspaceKey(row.workspacePath)
    const chats = projects.get(key)
    if (chats) chats.push(row)
    else projects.set(key, [row])
  }
  const agents = []
  for (const chats of projects.values()) {
    // Keep the original chat ID across later conversations in this workspace.
    const first = chats.reduce((a, b) => a.sequence < b.sequence ? a : b)
    if (id !== undefined && id !== first.id) continue
    if (chatId !== undefined) {
      if (!id || !chats.some(row => row.id === chatId)) throw new HttpError(404, '此项目中没有该会话。')
      const chat = store.chat(chatId)!
      const start = chat.messages.findLastIndex(message => message.role === 'user')
      const request = chat.messages[start]
      const calls = (request ? chat.messages.slice(start + 1) : []).flatMap(message => {
        const records = message.toolCalls ?? (message.activities ?? []).flatMap(({ at, tool }) => tool ? [managerCallPreview(at, tool)] : [])
        const active = chat.status === 'pending' && chat.activeAssistantId === message.id
        return records.map(record => {
          let call = record
          if (record.state === 'running' && !active) {
            // Transfers settle activities directly. Interrupted replies have no terminal event.
            const tool = message.activities?.find(entry => entry.tool?.id === record.id)?.tool
            call = tool && tool.state !== 'running' ? managerCallPreview(record.at, tool) : { ...record, state: 'cancelled' }
          }
          return { ...call, messageId: message.id }
        })
      })
      const page = calls.slice(offset, offset + 25)
      return { id, chatId, request: request ? { id: request.id, text: questionPreview(request.text), at: request.createdAt } : null,
        totalCalls: calls.length, calls: page.map((call, index) => ({ sequence: offset + index + 1, ...call })),
        nextOffset: offset + page.length < calls.length ? offset + page.length : null,
        ...(includeGit && { git: await projectGitSummary(first.workspacePath) }) }
    }
    const sessions = chats.map(chat => {
      const waiting = waits(store, chat)
      return { ...summary(chat, waiting), waiting }
    })
    const states = sessions.map(chat => chat.status)
    const projectStatus = (['waiting', 'running', 'paused', 'error', 'idle'] as const).find(s => states.includes(s))!
    const relevant = sessions.find(chat => chat.status === projectStatus)!
    const overview = { id: first.id, name: relevant.name, workspacePath: first.workspacePath, title: relevant.title,
      updatedAt: sessions[0].updatedAt, status: projectStatus, waitingCount: sessions.reduce((n, s) => n + s.waitingCount, 0), sessionCount: chats.length }
    const currentTask = chats.find(chat => chat.currentTask)?.currentTask
    const project = { ...overview, unreadCount: chats.filter(chat => chat.unread).length, ...(currentTask && { currentTask }) }
    if (id === undefined) { agents.push(project); continue }
    const waiting = sessions.flatMap(chat => chat.waiting.map(item => ({ ...item, chatId: chat.id })))
    const results = chats.map(chat => latestResult(store, chat)).filter(result => result !== null)
    const recent = results.sort((a, b) => b.at.localeCompare(a.at))[0] ?? null
    return { ...project, latestChatId: sessions[0].id, waiting, latestResult: recent,
      ...(includeGit && { git: await projectGitSummary(first.workspacePath) }) }
  }
  if (id !== undefined) throw new HttpError(404, '项目 Agent 不存在。')
  return { agents }
}
