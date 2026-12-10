import { createHash } from 'node:crypto'
import { join, relative } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { LocalState } from './local-state'
import type { ManagerChat } from '../shared/manager'
import { replyLanguagePrefix } from '../shared/alpha-settings'
import { workspaceAgentName, workspaceKey } from '../shared/workspace'
import type { WorkspaceHistory } from '../shared/workspace-history'
import { HttpError } from './http'
import { rootAgentAddress } from './team-context'

// Caller holds the store write lock. Only rewrite structured ownership fields;
// prompts, tool results, and filesystem permission grants are not workspace IDs.
export function migrateWorkspacePaths(db: DatabaseSync, state: LocalState, previous: { revision: number; history: WorkspaceHistory | null }, source: string, target: string, migrateFiles: (move: (path: string) => string) => void) {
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

  for (const [file, prefix] of [['manager-preferences', 'model-choice:'], ['client-preferences', 'alpha.manager.selected.'], ['client-preferences', replyLanguagePrefix]] as const) {
    const entries = state.entries(file)
    const keys = Object.keys(entries).filter(key => key.startsWith(prefix))
    for (const key of keys) {
      const next = prefix + workspaceKey(migrate(key.slice(prefix.length)))
      if (next !== key) {
        state.set(file, next, entries[key])
        state.set(file, key)
      }
    }
  }
  migrateFiles(migrate)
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
  state.set('manager-preferences', 'workspace-history', snapshot)
  return snapshot
}
