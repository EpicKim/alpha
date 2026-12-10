import { createHash } from 'node:crypto'
import { join, relative } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { ManagerChat } from '../shared/manager'
import { replyLanguagePrefix } from '../shared/alpha-settings'
import { workspaceAgentName, workspaceKey } from '../shared/workspace'
import type { WorkspaceHistory } from '../shared/workspace-history'
import { HttpError } from './http'
import { rootAgentAddress } from './team-context'

// Caller holds the store write lock. Only rewrite structured ownership fields;
// prompts, tool results, and filesystem permission grants are not workspace IDs.
export function migrateWorkspacePaths(db: DatabaseSync, previous: { revision: number; history: WorkspaceHistory | null }, source: string, target: string) {
  const { history } = previous
  const from = workspaceKey(source), to = workspaceKey(target)
  if (!history?.paths.some(path => workspaceKey(path) === from)) throw new HttpError(409, '该 Agent 已不在工作区列表中。')
  const under = (key: string, base: string) => key === base || key.startsWith(base + '/')
  function migrate(path: string) {
    const key = workspaceKey(path)
    if (key === from) return target
    if (under(key, from)) return join(target, relative(source, path))
    if (under(key, to)) throw new HttpError(409, '目标目录已有 Agent 数据，请选择其他名称。')
    return path
  }
  const busy = () => { throw new HttpError(409, '请先结束 Agent 的任务，再重命名。') }
  const snapshot = { revision: previous.revision + 1, history: {
    paths: history.paths.map(migrate), current: migrate(history.current),
    ...(history.trashedPaths && { trashedPaths: history.trashedPaths.map(migrate) }),
  } }

  for (const [table, prefix] of [['manager_preferences', 'model-choice:'], ['client_preferences', 'alpha.manager.selected.'], ['client_preferences', replyLanguagePrefix]]) {
    const rows = db.prepare(`SELECT key FROM ${table} WHERE substr(key,1,?)=?`).all(prefix.length, prefix)
    const update = db.prepare(`UPDATE ${table} SET key=? WHERE key=?`)
    // Check even orphaned destination entries before changing any key.
    for (const { key } of rows) migrate(String(key).slice(prefix.length))
    for (const row of rows) {
      const key = String(row.key), next = prefix + workspaceKey(migrate(key.slice(prefix.length)))
      if (next !== key) update.run(next, key)
    }
  }
  const updateSchedule = db.prepare("UPDATE scheduled_tasks SET body=json_set(body,'$.workspacePath',?) WHERE id=?")
  for (const task of db.prepare("SELECT id,body ->> '$.workspacePath' AS path FROM scheduled_tasks").all()) {
    const next = migrate(String(task.path))
    if (next !== task.path) updateSchedule.run(next, task.id)
  }
  const scopes = new Map<string, string>()
  const hash = (workspace: string, recipient: string) => createHash('sha256').update(JSON.stringify([workspace, recipient])).digest('hex')
  const steps = db.prepare('SELECT DISTINCT workspace, recipient FROM manager_model_steps').all()
  const moveSteps = db.prepare('UPDATE manager_model_steps SET workspace=? WHERE workspace=? AND recipient=?')
  for (const row of steps) {
    const path = String(row.workspace), next = migrate(path), recipient = String(row.recipient)
    if (next === path) continue
    scopes.set(hash(path, recipient), hash(next, recipient))
    moveSteps.run(next, path, recipient)
  }
  const updateChat = db.prepare('UPDATE manager_chats SET body=?,title=? WHERE id=?')
  // Older conversations can have message paths which differ from the chat's current
  // workspace. Filter in SQLite and load affected transcripts one at a time.
  const matches = (path: string) => `(${path} IN (:from,:to) OR instr(${path},:from || '/')=1 OR instr(${path},:to || '/')=1)`
  const ids = db.prepare(`SELECT id FROM manager_chats WHERE ${matches("workspace_key(body ->> '$.workspacePath')")}
    OR EXISTS (SELECT 1 FROM json_each(body,'$.messages') m WHERE ${matches("workspace_key(m.value ->> '$.workspacePath')")})`).all({ from, to })
  const loadChat = db.prepare('SELECT body FROM manager_chats WHERE id=?')
  for (const { id } of ids) {
    const chat: ManagerChat = JSON.parse(String(loadChat.get(id)!.body))
    const owner = chat.workspacePath, nextOwner = owner && migrate(owner)
    let changed = owner !== nextOwner
    if (changed) {
      chat.workspacePath = nextOwner
      if (chat.projectOrigin && chat.title === workspaceAgentName(owner)) chat.title = workspaceAgentName(nextOwner)
    }
    for (const message of chat.messages) {
      const path = message.workspacePath ?? owner
      if (!path) continue
      const next = migrate(path)
      if (path === next) continue
      changed = true
      if (message.workspacePath) message.workspacePath = next
      const oldRoot = rootAgentAddress(workspaceAgentName(path)), newRoot = rootAgentAddress(workspaceAgentName(next))
      for (const agent of message.subagents ?? []) {
        if (agent.agentAddress?.startsWith(oldRoot + '/')) agent.agentAddress = newRoot + agent.agentAddress.slice(oldRoot.length)
        if (agent.historyScope) agent.historyScope = scopes.get(agent.historyScope) ?? agent.historyScope
      }
    }
    if (!changed) continue
    if (chat.status === 'pending' || chat.paused?.manager) busy()
    updateChat.run(JSON.stringify(chat), chat.title, id)
  }
  // Use json_set rather than serializing run payloads, which can contain large tool outputs.
  const updateRun = db.prepare(`UPDATE runs SET body=CASE WHEN ? IS NULL THEN body ELSE json_set(body,'$.directory',?) END,
    workflow=CASE WHEN ? IS NULL THEN workflow ELSE json_set(workflow,'$.workspacePath',?) END WHERE id=?`)
  for (const row of db.prepare(`SELECT id,status,body ->> '$.directory' AS directory, workflow ->> '$.workspacePath' AS project FROM runs`).all()) {
    const dir = typeof row.directory === 'string' ? migrate(row.directory) : null
    const project = typeof row.project === 'string' ? migrate(row.project) : null
    if (dir === row.directory && project === row.project) continue
    if (['running', 'queued', 'waiting', 'paused'].includes(String(row.status))) busy()
    updateRun.run(dir, dir, project, project, row.id)
  }
  const updateWorkflow = db.prepare('UPDATE workflows SET body=? WHERE id=?')
  for (const row of db.prepare("SELECT id,body FROM workflows WHERE json_type(body,'$.project')='text' ").all()) {
    const record = JSON.parse(String(row.body)), project = migrate(record.project), consumer = record.consumer && migrate(record.consumer)
    if (record.project !== project || record.consumer !== consumer) updateWorkflow.run(JSON.stringify({ ...record, project, consumer }), row.id)
  }
  db.prepare("UPDATE manager_preferences SET body=? WHERE key='workspace-history'").run(JSON.stringify(snapshot))
  return snapshot
}
