import { taskResult } from './a2a-result'
import { JsonFiles } from './json-files'
import { runSummaryText } from '../shared/run-summary'
import { scheduleScope, type ScheduledTask } from '../shared/schedule'
import { capabilities } from '../shared/capabilities'
import { replyLanguageKey } from '../shared/alpha-settings'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import type { Message } from '@mariozechner/pi-ai'
import { latestMessagePreview, type ManagerChat, type ManagerSummary } from '../shared/manager'
import { workspaceKey } from '../shared/workspace'
import type { ManagerChoice } from '../shared/manager-models'
import { decodeHistory, type WorkspaceHistory } from '../shared/workspace-history'
import type { Run, Workflow } from '../shared/types'
import type { AccessGrant, PermissionMode } from '../shared/file-access'
import { interruptSubagents } from './agent-progress'
import { storedWorkflow, WorkflowFiles } from './workflow-files'
import { projectWorkflowDirectory, readProject, submoduleDirectories } from './project-workflows'
import { toolContentPreview } from './error-detail'
import { HttpError } from './http'
import { resolveWorkspacePath } from './paths'
import { migrateWorkspacePaths } from './workspace-path-migration'

type Row = Record<string, unknown>
type ProjectReference = { project: string; sourceId?: string; consumer?: string }
const attachmentDirectories = new Set<string>()

export function isAttachmentPath(path: string) {
  if (!isAbsolute(path)) return false
  const target = resolve(path)
  return [...attachmentDirectories].some(directory => {
    const rel = relative(directory, target)
    return rel && !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)
  })
}

export interface A2ASubmission {
  result?: ReturnType<typeof taskResult>
  workflowId: string
  runId: string
  contextId: string
  message: Record<string, unknown>
}

interface A2AReply extends A2ASubmission {
  questionId: string
}

function decode<T>(row: Row): T {
  return JSON.parse(row.body as string) as T
}

export function interrupted(run: Run, reason?: string): Run {
  for (const node of run.subagents) interruptSubagents(node, reason ?? '本次运行已取消。')
  return {
    ...run,
    status: 'cancelled',
    finishedAt: new Date().toISOString(),
    subagents: run.subagents.map((node) =>
      node.status === 'queued' || node.status === 'running' || node.status === 'waiting'
        ? { ...node, status: 'cancelled', ...(reason ? { error: reason } : {}) }
        : node,
    ),
  }
}

function ownerAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

function piNodes(json: string, runHistory = false): string {
  const record = JSON.parse(json) as { subagents: Record<string, unknown>[] }
  let changed = false
  for (const node of record.subagents ?? []) {
    const agent = node.agent
    if (agent !== 'codex' && agent !== 'claude' && agent !== 'a2a') continue
    if (runHistory && node.status !== 'queued' && node.status !== 'waiting') {
      node.historicalAgent = agent
    }
    node.agent = 'pi'
    delete node.a2aUrl
    changed = true
  }
  return changed ? JSON.stringify(record) : json
}

// Run under the same write transaction as seeding and interrupted-run recovery.
function migrateExecutors(db: DatabaseSync, existing: boolean) {
  if (db.prepare("SELECT key FROM settings WHERE key = 'pi-sdk-v1'").get()) return
  if (existing) {
    const runUpdate = db.prepare('UPDATE runs SET body = ?, workflow = ? WHERE id = ?')
    for (const { id, body, workflow } of db.prepare('SELECT id, body, workflow FROM runs').iterate()) {
      const history = piNodes(String(body), true)
      const snapshot = piNodes(String(workflow))
      if (history !== body || snapshot !== workflow) runUpdate.run(history, snapshot, id)
    }
  }
  db.exec("INSERT INTO settings (key) VALUES ('pi-sdk-v1')")
}

// Older activity rows only kept the failure flag. Normal chats also kept the
// redacted tool result in the model history for that user turn.
function restoreToolErrors(db: DatabaseSync) {
  if (db.prepare("SELECT key FROM settings WHERE key = 'tool-errors-v1'").get()) return
  const find = db.prepare(`SELECT json_extract(result.value, '$.content') AS content
    FROM manager_model_steps AS step, json_each(step.body) AS result
    WHERE step.chat = ? AND step.user_id = ? AND result.value ->> '$.role' = 'toolResult'
      AND result.value ->> '$.isError' = 1 AND result.value ->> '$.toolCallId' = ?
      AND result.value ->> '$.toolName' = ? LIMIT 2`)
  const update = db.prepare('UPDATE manager_chats SET body = ? WHERE id = ?')
  for (const row of db.prepare(`SELECT body FROM manager_chats WHERE body LIKE '%"state":"failed"%'`).iterate()) {
    const chat = decode<ManagerChat>(row)
    let userId = ''
    let changed = false
    for (const message of chat.messages) {
      if (message.role === 'user') { userId = message.id; continue }
      for (const { tool } of message.activities ?? []) {
        if (tool?.state !== 'failed' || tool.errorDetail) continue
        const id = tool.id.slice(tool.id.indexOf(':') + 1)
        const results = find.all(chat.id, userId, id, tool.name)
        if (results.length !== 1 || typeof results[0].content !== 'string') continue
        const detail = toolContentPreview(JSON.parse(results[0].content))
        if (detail) { tool.errorDetail = detail; changed = true }
      }
    }
    if (changed) update.run(JSON.stringify(chat), chat.id)
  }
  db.exec("INSERT INTO settings (key) VALUES ('tool-errors-v1')")
}

function renameBrowserActivities(db: DatabaseSync) {
  if (db.prepare("SELECT key FROM settings WHERE key = 'browser-use-v1'").get()) return
  const update = db.prepare('UPDATE manager_chats SET body = ? WHERE id = ?')
  for (const row of db.prepare("SELECT body FROM manager_chats WHERE instr(body, 'ego_browser') > 0 ORDER BY rowid").iterate()) {
    const chat = decode<ManagerChat>(row)
    let changed = false
    for (const message of chat.messages) {
      for (const { tool } of message.activities ?? []) {
        if (tool?.name !== 'ego_browser') continue
        tool.name = 'browser_use'
        changed = true
      }
    }
    if (changed) update.run(JSON.stringify(chat), chat.id)
  }
  db.exec("INSERT INTO settings (key) VALUES ('browser-use-v1')")
}

export class Store {
  private readonly db: DatabaseSync
  private readonly attachmentDirectory: string

  private readonly json = new JsonFiles()
  private get refsPath() { return join(this.directory, 'project-workflow-references.json') }
  private get references() { return new Map(this.json.read<[string, ProjectReference][]>(this.refsPath) ?? []) }
  private writing = false
  private readonly files = new WorkflowFiles()
  private readonly globalDirectory: string

  constructor(
    readonly directory: string,
    seeds: Workflow[],
  ) {
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    const attachmentDirectory = join(directory, 'attachments')
    mkdirSync(attachmentDirectory, { recursive: true, mode: 0o700 })
    this.attachmentDirectory = realpathSync.native(attachmentDirectory)
    attachmentDirectories.add(this.attachmentDirectory)
    this.globalDirectory = join(directory, 'workflows')
    this.db = new DatabaseSync(join(directory, 'workflows.sqlite'))
    this.db.function('workspace_key', { deterministic: true }, value => workspaceKey(typeof value === 'string' ? value : ''))
    this.db.exec(`
      PRAGMA trusted_schema = OFF;
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS manager_preferences (key TEXT PRIMARY KEY, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS client_preferences (key TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE IF NOT EXISTS workflow_sessions (
        id TEXT PRIMARY KEY, started TEXT NOT NULL, status TEXT NOT NULL, owner INTEGER NOT NULL,
        body TEXT NOT NULL, workflow TEXT NOT NULL
      );
      PRAGMA temp_store = MEMORY;
      CREATE TEMP TABLE finished_sessions (id TEXT PRIMARY KEY, started TEXT, status TEXT, body TEXT, workflow TEXT, expires INTEGER);
      CREATE TEMP VIEW current_sessions AS SELECT id,started,status,body,workflow FROM workflow_sessions
        UNION ALL SELECT id,started,status,body,workflow FROM finished_sessions WHERE expires > unixepoch();
      CREATE TABLE IF NOT EXISTS a2a_submissions (
        workflow TEXT NOT NULL, message TEXT NOT NULL, run TEXT NOT NULL UNIQUE, body TEXT NOT NULL,
        PRIMARY KEY (workflow, message)
      );
      CREATE TABLE IF NOT EXISTS a2a_replies (
        workflow TEXT NOT NULL, message TEXT NOT NULL, run TEXT NOT NULL, body TEXT NOT NULL,
        PRIMARY KEY (workflow, message)
      );
      CREATE TABLE IF NOT EXISTS manager_chats (
        id TEXT PRIMARY KEY, title TEXT NOT NULL, updated TEXT NOT NULL, status TEXT NOT NULL,
        owner INTEGER, body TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS manager_context_text (
        chat TEXT NOT NULL, reply TEXT NOT NULL, request TEXT NOT NULL UNIQUE, body TEXT NOT NULL,
        PRIMARY KEY (chat, reply)
      );
      CREATE TABLE IF NOT EXISTS manager_model_steps (
        chat TEXT NOT NULL, user_id TEXT NOT NULL, workspace TEXT NOT NULL, recipient TEXT NOT NULL,
        cost INTEGER NOT NULL, body TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS access_grants (
        id TEXT PRIMARY KEY, created TEXT NOT NULL, body TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS manager_steps ON manager_model_steps(chat, workspace, recipient, user_id);
      CREATE INDEX IF NOT EXISTS manager_steps_recent ON manager_model_steps(chat, workspace, recipient);
      CREATE INDEX IF NOT EXISTS manager_updated ON manager_chats(updated DESC);
    `)
    this.db.exec('BEGIN IMMEDIATE')
    this.writing = true
    try {
      const lastChoice = this.preferredModelChoice
      const history = this.workspaceHistory.history
      for (const path of ['', scheduleScope, ...(history?.paths ?? []), ...(history?.trashedPaths ?? [])]) this.seedWorkspaceChoice(path, lastChoice)
      this.migrateAttachments()
      const existing = Boolean(this.db.prepare("SELECT key FROM settings WHERE key = 'seeded'").get())
      if (!this.db.prepare("SELECT name FROM pragma_table_info('manager_chats') WHERE name = 'preview'").get()) {
        this.db.exec("ALTER TABLE manager_chats ADD COLUMN preview TEXT NOT NULL DEFAULT ''")
        const update = this.db.prepare('UPDATE manager_chats SET preview = ? WHERE id = ?')
        for (const row of this.db.prepare('SELECT id, body FROM manager_chats ORDER BY rowid').iterate()) {
          update.run(latestMessagePreview(decode<ManagerChat>(row).messages), row.id)
        }
      }
      if (!this.db.prepare("SELECT name FROM pragma_table_info('manager_chats') WHERE name = 'read_reply'").get())
        this.db.exec('ALTER TABLE manager_chats ADD COLUMN read_reply TEXT')
      this.db.exec("UPDATE OR REPLACE settings SET key='disabled-capability:alpha:alpha_control' WHERE key='disabled-capability:alpha:create_project'")
      // Merge previous role switches conservatively: either disabled flag wins.
      const mergeSwitch = this.db.prepare('UPDATE OR REPLACE settings SET key = ? WHERE key IN (?, ?)')
      for (const id of Object.keys(capabilities)) {
        const oldId = id === 'spawn_agent' ? 'spawn' : id
        mergeSwitch.run('disabled-tool:' + id, 'disabled-capability:alpha:' + oldId, 'disabled-capability:subagent:' + oldId)
      }
      this.migrateStorage()
      restoreToolErrors(this.db)
      renameBrowserActivities(this.db)
      if (!existing && seeds.length) this.files.edit(this.globalDirectory, saved => saved.length ? saved : seeds)
      if (!existing) this.db.exec("INSERT INTO settings (key) VALUES ('seeded'), ('manager-yolo'), ('windows-host-terminal')")
      for (const row of this.db
        .prepare("SELECT body, owner FROM workflow_sessions WHERE status IN ('running', 'queued')")
        .all()) {
        if (!ownerAlive(Number(row.owner)))
          this.saveRun(interrupted(decode<Run>(row), '服务已停止，运行中断。'))
      }
      for (const row of this.db
        .prepare("SELECT body, owner FROM manager_chats WHERE status = 'pending'")
        .all()) {
        if (!ownerAlive(Number(row.owner))) {
          const chat = decode<ManagerChat>(row)
          for (const message of chat.messages) interruptSubagents(message, '服务已停止，subagent 执行中断。')
          this.saveChat({
            ...chat,
            activeRequestId: undefined, activeAssistantId: undefined,
            status: 'error',
            error: '服务已停止，本次规划中断。可以重新发送任务。',
            updatedAt: new Date().toISOString(),
          })
        }
      }
      this.json.commit(() => this.files.commit(() => this.db.exec('COMMIT')))
    } catch (error) {
      this.db.exec('ROLLBACK')
      this.db.close()
      throw error
    } finally {
      this.writing = false
      this.json.clear()
      this.files.release()
    }
  }

  close() {
    this.db.close()
  }

  get preferredModelChoice(): ManagerChoice | undefined {
    const row = this.db.prepare("SELECT body FROM manager_preferences WHERE key = 'model-choice'").get()
    return row && decode<ManagerChoice>(row)
  }

  get workspaceHistory(): { revision: number; history: WorkspaceHistory | null } {
    const row = this.db.prepare("SELECT body FROM manager_preferences WHERE key = 'workspace-history'").get()
    if (!row) return { revision: 0, history: null }
    const { revision, history } = decode<{ revision: number; history: WorkspaceHistory }>(row)
    return { revision, history: decodeHistory(history) }
  }

  get clientPreferences(): Record<string, string> {
    const preferences: Record<string, string> = {}
    for (const row of this.db.prepare('SELECT key, value FROM client_preferences WHERE value IS NOT NULL').iterate())
      preferences[String(row.key)] = String(row.value)
    return preferences
  }

  saveClientPreferences(values: unknown) {
    if (!values || typeof values !== 'object' || Array.isArray(values))
      throw new HttpError(400, '客户端偏好格式无效。')
    return this.transaction(() => {
      const update = this.db.prepare('INSERT OR REPLACE INTO client_preferences (key, value) VALUES (?, ?)')
      const remove = this.db.prepare('DELETE FROM client_preferences WHERE key = ?')
      for (const [key, value] of Object.entries(values)) {
        if (!key.startsWith('alpha.') || (value !== null && typeof value !== 'string'))
          throw new HttpError(400, '客户端偏好键或值无效。')
        if (value === null) remove.run(key)
        else update.run(key, value)
      }
      return this.clientPreferences
    })
  }

  saveWorkspaceHistory(revision: unknown, value: unknown) {
    if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0)
      throw new HttpError(400, '工作区历史版本无效。')
    const strings = (list: unknown) => Array.isArray(list) && list.every(item => typeof item === 'string')
    if (!value || typeof value !== 'object' || !('current' in value) || typeof value.current !== 'string'
      || !('paths' in value) || !strings(value.paths)
      || ('trashedPaths' in value && !strings(value.trashedPaths)))
      throw new HttpError(400, '工作区历史格式无效。')
    const history = decodeHistory(value as WorkspaceHistory)
    return this.writeDefinition(() => {
      const previous = this.workspaceHistory
      if (previous.revision !== revision)
        throw new HttpError(409, '其他窗口已修改工作区列表。')
      // Existing entries may be on disconnected drives. Validate additions and restores only.
      const known = new Set(previous.history?.paths)
      for (const path of history.paths) {
        if (!known.has(path) && resolveWorkspacePath(path) !== path)
          throw new HttpError(400, '请使用工作区文件夹的实际路径。')
      }
      for (const path of history.paths) {
        if (!known.has(path)) this.seedWorkspaceChoice(path, this.preferredModelChoice)
      }
      const knownTrash = new Set(previous.history?.trashedPaths)
      for (const path of history.trashedPaths ?? []) {
        if (!known.has(path) && !knownTrash.has(path))
          throw new HttpError(400, '只能将已有工作区移入回收箱。')
      }
      const retained = new Set([...history.paths, ...(history.trashedPaths ?? [])].map(path => workspaceKey(path)))
      for (const path of [...known, ...knownTrash]) {
        if (!retained.has(workspaceKey(path))) {
          this.db.prepare('DELETE FROM client_preferences WHERE key = ?').run(replyLanguageKey(path))
          this.db.prepare('DELETE FROM manager_preferences WHERE key = ?').run('model-choice:' + workspaceKey(path))
        }
      }
      const snapshot = { revision: revision + 1, history }
      this.db.prepare("INSERT OR REPLACE INTO manager_preferences (key, body) VALUES ('workspace-history', ?)").run(JSON.stringify(snapshot))
      return snapshot
    })
  }

  renameWorkspace(source: string, target: string) {
    return this.writeDefinition(() => migrateWorkspacePaths(this.db, this.workspaceHistory, source, target, migrate => {
      for (const task of this.schedules(true)) {
        const path = migrate(task.workspacePath)
        if (path !== task.workspacePath) this.saveSchedule({ ...task, workspacePath: path })
      }
      const refs = this.references
      for (const ref of refs.values()) {
        ref.project = migrate(ref.project)
        if (ref.consumer) ref.consumer = migrate(ref.consumer)
      }
      if (refs.size) this.json.stage(this.refsPath, [...refs])
    }))
  }

  seedWorkspaceChoice(path: string, choice?: ManagerChoice) {
    this.db.prepare('INSERT OR IGNORE INTO manager_preferences (key, body) VALUES (?, ?)')
      .run('model-choice:' + workspaceKey(path), JSON.stringify(choice ?? null))
  }

  workspaceChoice(path: string): ManagerChoice | undefined {
    const row = this.db.prepare('SELECT body FROM manager_preferences WHERE key = ?').get('model-choice:' + workspaceKey(path))
    return row ? decode<ManagerChoice | null>(row) ?? undefined : this.preferredModelChoice
  }

  setWorkspaceChoice(path: string, choice: ManagerChoice) {
    this.writeDefinition(() => {
      this.db.prepare('INSERT OR REPLACE INTO manager_preferences (key, body) VALUES (?, ?)')
        .run('model-choice:' + workspaceKey(path), JSON.stringify(choice))
      this.setPreferredModelChoice(choice)
    })
  }

  setPreferredModelChoice(choice: ManagerChoice) {
    this.db.prepare("INSERT OR REPLACE INTO manager_preferences (key, body) VALUES ('model-choice', ?)").run(JSON.stringify(choice))
  }

  get permissionMode(): PermissionMode {
    return this.db.prepare("SELECT key FROM settings WHERE key = 'manager-yolo'").get() ? 'yolo' : 'ask'
  }

  get rtkEnabled(): boolean {
    return !!this.db.prepare("SELECT key FROM settings WHERE key = 'rtk-enabled'").get()
  }

  setRtkEnabled(enabled: boolean) {
    if (enabled) this.db.prepare("INSERT OR IGNORE INTO settings (key) VALUES ('rtk-enabled')").run()
    else this.db.prepare("DELETE FROM settings WHERE key = 'rtk-enabled'").run()
  }

  get windowsHostTerminal(): boolean {
    return !!this.db.prepare("SELECT key FROM settings WHERE key = 'windows-host-terminal'").get()
  }

  setWindowsHostTerminal(enabled: boolean) {
    if (enabled) this.db.prepare("INSERT OR IGNORE INTO settings (key) VALUES ('windows-host-terminal')").run()
    else this.db.prepare("DELETE FROM settings WHERE key = 'windows-host-terminal'").run()
  }

  setPermissionMode(mode: unknown): PermissionMode {
    if (mode === 'yolo') this.db.prepare("INSERT OR IGNORE INTO settings (key) VALUES ('manager-yolo')").run()
    else if (mode === 'ask') this.db.prepare("DELETE FROM settings WHERE key = 'manager-yolo'").run()
    else throw new HttpError(400, '请选择 Ask 或 YOLO。')
    return mode
  }

  listAccessGrants(): AccessGrant[] {
    const values: AccessGrant[] = []
    for (const row of this.db.prepare('SELECT body FROM access_grants ORDER BY created').all()) {
      try {
        values.push(JSON.parse(row.body as string) as AccessGrant)
      } catch {
        // A malformed old row must not stop the permission store from loading.
      }
    }
    return values
  }

  saveAccessGrant(grant: AccessGrant) {
    this.writeDefinition(() => {
      this.db.prepare('INSERT OR REPLACE INTO access_grants (id, created, body) VALUES (?, ?, ?)')
        .run(grant.id, new Date().toISOString(), JSON.stringify(grant))
    })
  }

  deleteAccessGrant(id: string) {
    this.writeDefinition(() => {
      this.db.prepare('DELETE FROM access_grants WHERE id = ?').run(id)
    })
  }

  /** Keep related writes indivisible. The callback must complete synchronously. */
  transaction<T>(write: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    this.writing = true
    try {
      const result = write()
      this.json.commit(() => this.files.commit(() => this.db.exec('COMMIT')))
      return result
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    } finally {
      this.writing = false
      this.json.clear()
      this.files.release()
    }
  }

  private writeDefinition<T>(write: () => T): T {
    return this.writing ? write() : this.transaction(write)
  }

  // Selecting a checkout also discovers project definitions created on another installation.
  discoverProject(path: string) {
    this.writeDefinition(() => {
      const refs = this.references
      const existing = new Map([...refs].filter(([, ref]) => (ref.consumer ?? ref.project) === path))
      const prior = new Map([...existing].map(([id, ref]) => [JSON.stringify([ref.project, ref.sourceId ?? id, ref.consumer]), id]))
      for (const id of existing.keys()) refs.delete(id)
      const globals = new Set(this.files.read(this.globalDirectory).map(item => item.id))
      for (const project of [path, ...submoduleDirectories(path)]) {
        for (const workflow of readProject(project, undefined, this.files)) {
          const consumer = project === path ? undefined : path
          const ref: ProjectReference = { project, sourceId: workflow.id, ...(consumer && { consumer }) }
          let id = prior.get(JSON.stringify([project, workflow.id, consumer])) ?? workflow.id
          if (globals.has(id) || refs.has(id) || (consumer && id === workflow.id)) {
            const base = (consumer ? 'submodule-' : 'project-') + createHash('sha256').update(JSON.stringify(ref)).digest('hex')
            id = base
            for (let n = 2; globals.has(id) || refs.has(id); n++) id = base + '-' + n
          }
          refs.set(id, ref)
        }
      }
      if (refs.size || existing.size) this.json.stage(this.refsPath, [...refs])
    })
  }

  private projectFor(id: string) { return this.references.get(id) }

  workflows(workspace?: string): Workflow[] {
    const items = [...this.files.read(this.globalDirectory)]
    const projects = new Map<string, Map<string, Workflow>>()
    for (const [id, ref] of this.references) {
      const path = ref.consumer ?? ref.project
      if (workspace !== undefined && path !== workspace) continue
      if (!projects.has(ref.project)) projects.set(ref.project, new Map(readProject(ref.project, undefined, this.files).map(item => [item.id, item])))
      const item = projects.get(ref.project)!.get(ref.sourceId ?? id)
      if (item) items.push({ ...item, id, workspacePath: path })
    }
    return items
  }

  workflow(id: string, workspace?: string): Workflow {
    const ref = this.projectFor(id)
    const scope = ref?.consumer ?? ref?.project
    if (scope && workspace !== undefined && scope !== workspace) throw new HttpError(404, '当前工作区中没有这个工作流。')
    const workflow = ref ? readProject(ref.project, ref.sourceId ?? id, this.files)[0] : this.files.read(this.globalDirectory).find(item => item.id === id)
    if (!workflow) throw new HttpError(404, '工作流不存在。')
    return ref ? { ...workflow, id, workspacePath: scope } : workflow
  }

  private fileFor(project?: string, create = false) {
    if (!project) return this.globalDirectory
    const path = projectWorkflowDirectory(project, create, this.files)
    if (!path) throw new HttpError(404, '找不到工作流所在的项目。')
    return path
  }

  create(workflow: Workflow, project?: string): Workflow {
    return this.writeDefinition(() => {
      const fresh = storedWorkflow({ ...workflow, updatedAt: new Date().toISOString() })
      delete fresh.workspacePath
      if (this.projectFor(fresh.id) || (project && this.files.read(this.globalDirectory).some(item => item.id === fresh.id)))
        throw new HttpError(409, '工作流 ID 已存在。')
      this.files.edit(this.fileFor(project, true), items => {
        if (items.some(item => item.id === fresh.id)) throw new HttpError(409, '工作流 ID 已存在。')
        return [...items, fresh]
      })
      if (project) this.json.stage(this.refsPath, [...this.references.set(fresh.id, { project })])
      return project ? { ...fresh, workspacePath: project } : fresh
    })
  }

  update(workflow: Workflow): Workflow {
    return this.writeDefinition(() => {
      const project = this.projectFor(workflow.id)
      const sourceId = project?.sourceId ?? workflow.id
      let fresh!: Workflow
      this.files.edit(this.fileFor(project?.project), items => {
        const existing = items.find(item => item.id === sourceId)
        if (!existing) throw new HttpError(404, '工作流不存在。')
        if (workflow.updatedAt !== existing.updatedAt) throw new HttpError(409, '其他窗口已修改此工作流，请刷新后重试。')
        const previous = Date.parse(existing.updatedAt)
        const nextTime = Number.isFinite(previous) ? Math.max(Date.now(), previous + 1) : Date.now()
        fresh = storedWorkflow({ ...workflow, id: sourceId, updatedAt: new Date(nextTime).toISOString() })
        delete fresh.workspacePath
        return items.map(item => item.id === sourceId ? fresh : item)
      })
      return project ? { ...fresh, id: workflow.id, workspacePath: project.consumer ?? project.project } : fresh
    })
  }

  delete(id: string) {
    this.writeDefinition(() => {
      const project = this.projectFor(id)
      const sourceId = project?.sourceId ?? id
      this.files.edit(this.fileFor(project?.project), items => {
        if (!items.some(item => item.id === sourceId)) throw new HttpError(404, '工作流不存在。')
        return items.filter(item => item.id !== sourceId)
      })
      const refs = this.references
      if (refs.delete(id)) this.json.stage(this.refsPath, [...refs])
    })
  }

  runs(): Run[] {
    return this.db
      .prepare('SELECT body FROM current_sessions ORDER BY started DESC')
      .all()
      .map(decode<Run>)
  }

  run(id: string): Run {
    const row = this.db.prepare('SELECT body FROM current_sessions WHERE id = ?').get(id)
    if (!row) throw new HttpError(404, '这次工作流执行已结束或不存在。')
    return decode<Run>(row)
  }

  createRun(run: Run, snapshot: Workflow) {
    this.db
      .prepare(
        'INSERT INTO workflow_sessions (id, started, status, owner, body, workflow) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(
        run.id,
        run.startedAt,
        run.status,
        process.pid,
        JSON.stringify(run),
        JSON.stringify(snapshot),
      )
  }

  runWorkflow(id: string): Workflow {
    const row = this.db.prepare('SELECT workflow AS body FROM current_sessions WHERE id = ?').get(id)
    if (!row) throw new HttpError(404, '这次工作流执行已结束或不存在。')
    return decode<Workflow>(row)
  }

  saveRun(run: Run) {
    if (!run.finishedAt) {
      this.db.prepare('UPDATE workflow_sessions SET status=?, owner=?, body=? WHERE id=?').run(run.status, process.pid, JSON.stringify(run), run.id)
      return
    }
    this.writeDefinition(() => {
      const workflow = this.runWorkflow(run.id)
      this.deliverRunResult(run, workflow)
      // Give connected clients time to receive the final snapshot.
      this.db.exec('DELETE FROM finished_sessions WHERE expires <= unixepoch()')
      this.db.prepare('INSERT OR REPLACE INTO finished_sessions VALUES (?,?,?,?,?,unixepoch()+300)')
        .run(run.id, run.startedAt, run.status, JSON.stringify(run), JSON.stringify(workflow))
      this.db.prepare('DELETE FROM workflow_sessions WHERE id=?').run(run.id)
    })
  }

  hasRun(id: string) { return !!this.db.prepare('SELECT 1 FROM current_sessions WHERE id=?').get(id) }

  private deliverRunResult(run: Run, workflow: Workflow) {
    const submission = this.a2aByRun(run.id)
    if (submission) {
      submission.result = taskResult(run, submission, Number.MAX_SAFE_INTEGER, this)
      this.db.prepare('UPDATE a2a_submissions SET body=? WHERE run=?').run(JSON.stringify(submission), run.id)
    }
    const rows = this.db.prepare(`SELECT body FROM manager_chats WHERE EXISTS
      (SELECT 1 FROM json_each(manager_chats.body,'$.messages') m WHERE m.value ->> '$.runId' = ?)`).all(run.id)
    for (const row of rows) {
      const chat = decode<ManagerChat>(row)
      for (const message of chat.messages.filter(item => item.runId === run.id)) {
        message.workflowResult = runSummaryText(run)
        message.workflowFinishedAt = run.finishedAt
        message.workflowStatus = run.status
        if (message.workflowSave === 'pending') message.workflowDraft = workflow
      }
      this.updateChatTranscript(chat)
    }
  }

  a2aByMessage(workflowId: string, messageId: string): A2ASubmission | undefined {
    const row = this.db.prepare(`
      SELECT body FROM a2a_submissions WHERE workflow = ? AND message = ?
      UNION ALL SELECT body FROM a2a_replies WHERE workflow = ? AND message = ?
    `).get(workflowId, messageId, workflowId, messageId)
    return row && decode<A2ASubmission>(row)
  }

  a2aByRun(id: string): A2ASubmission | undefined {
    const row = this.db.prepare('SELECT body FROM a2a_submissions WHERE run = ?').get(id)
    return row && decode<A2ASubmission>(row)
  }

  // Completion writes the receipt and discards the active session in one transaction.
  // Read both sides in the same snapshot, including when the owner is another process.
  a2aState(id: string) {
    const row = this.db.prepare(`SELECT a.body AS submission, s.body AS session FROM a2a_submissions a
      LEFT JOIN workflow_sessions s ON s.id = a.run WHERE a.run = ?`).get(id)
    if (!row) return
    return { submission: JSON.parse(String(row.submission)) as A2ASubmission,
      run: row.session === null ? undefined : JSON.parse(String(row.session)) as Run }
  }

  addA2ASubmission(submission: A2ASubmission, messageId: string): boolean {
    if (this.a2aByMessage(submission.workflowId, messageId)) return false
    const { changes } = this.db.prepare(
      'INSERT INTO a2a_submissions (workflow, message, run, body) VALUES (?, ?, ?, ?) ON CONFLICT(workflow, message) DO NOTHING',
    ).run(submission.workflowId, messageId, submission.runId, JSON.stringify(submission))
    return Boolean(changes)
  }

  a2aReplies(id: string): A2AReply[] {
    return this.db.prepare('SELECT body FROM a2a_replies WHERE run = ? ORDER BY rowid')
      .all(id).map(decode<A2AReply>)
  }

  addA2AReply(submission: A2AReply, messageId: string) {
    if (this.a2aByMessage(submission.workflowId, messageId)) return false
    this.db.prepare('INSERT INTO a2a_replies (workflow, message, run, body) VALUES (?, ?, ?, ?)')
      .run(submission.workflowId, messageId, submission.runId, JSON.stringify(submission))
    return true
  }

  private schedulePath(id: string) {
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(id)) throw new HttpError(400, '任务 ID 无效。')
    return join(this.directory, 'schedules', id + '.json')
  }
  private scheduleIds() {
    return this.json.paths(join(this.directory, 'schedules')).map(path => basename(path, '.json'))
  }
  schedules(strict = false): ScheduledTask[] {
    const tasks: ScheduledTask[] = []
    for (const id of this.scheduleIds()) {
      try {
        const task = this.schedule(id)
        if (task) tasks.push(task)
      } catch (error) {
        if (strict) throw error
        console.error('定时任务配置读取失败', id, error)
      }
    }
    return tasks
  }
  dueScheduleIds(now: number): string[] {
    return this.schedules().filter(task => task.enabled && task.nextRun !== null && task.nextRun <= now)
      .sort((a, b) => a.nextRun! - b.nextRun!).map(task => task.id)
  }
  schedule(id: string) {
    const path = this.schedulePath(id)
    let task: ScheduledTask | undefined
    try { task = this.json.read<ScheduledTask>(path) } catch (error) {
      if (error instanceof SyntaxError) throw new HttpError(409, `定时任务 JSON 格式无效：${path}`)
      throw error
    }
    if (task === undefined) return
    if (task?.id !== id) throw new HttpError(409, `任务 ID 与文件名不一致：${path}`)
    if (typeof task.name !== 'string' || !task.name.trim() || typeof task.prompt !== 'string' || !task.prompt.trim()
      || typeof task.workspacePath !== 'string' || typeof task.modelChoice?.model !== 'string' || typeof task.enabled !== 'boolean'
      || (task.enabled ? !Number.isSafeInteger(task.nextRun) : task.nextRun !== null))
      throw new HttpError(409, `定时任务配置无效：${path}`)
    const rule = task.timing
    const validRule = rule?.kind === 'interval'
      ? Number.isSafeInteger(rule.anchor) && rule.anchor > 0 && rule.anchor < 8e15
        && Number.isInteger(rule.hours) && rule.hours >= 1 && rule.hours <= 8760
      : rule?.kind === 'weekly' && typeof rule.time === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(rule.time)
        && Array.isArray(rule.days) && rule.days.length > 0 && rule.days.every(d => Number.isInteger(d) && d >= 0 && d <= 6)
    if (!validRule) throw new HttpError(409, `定时任务执行时间无效：${path}`)
    return task
  }
  saveSchedule(task: ScheduledTask) {
    this.writeDefinition(() => this.json.stage(this.schedulePath(task.id), task))
  }
  deleteSchedule(id: string) {
    this.writeDefinition(() => this.json.stage(this.schedulePath(id)))
  }

  private migrateStorage() {
    const table = (name: string) => this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name)
    if (table('scheduled_tasks')) {
      for (const row of this.db.prepare('SELECT id, next_run, body FROM scheduled_tasks').all()) {
        const task = decode<ScheduledTask>(row)
        if (task.id !== row.id || task.nextRun !== row.next_run) throw new Error(`定时任务记录不一致：${row.id}`)
        const old = this.schedule(task.id)
        if (old && !isDeepStrictEqual(old, task)) throw new Error(`定时任务配置冲突：${task.id}`)
        this.json.stage(this.schedulePath(task.id), task)
        this.schedule(task.id) // Validate the staged file before retiring its database row.
      }
      this.db.exec('DROP TABLE scheduled_tasks')
    }
    if (table('workflows')) {
      const refs = this.references
      for (const row of this.db.prepare("SELECT id,body FROM workflows WHERE json_type(body,'$.project')='text'").all()) {
        refs.set(String(row.id), decode<ProjectReference>(row))
      }
      if (refs.size) this.json.stage(this.refsPath, [...refs])
      this.db.exec('DROP TABLE workflows')
    }
    if (table('runs')) {
      migrateExecutors(this.db, true)
      this.db.exec(`INSERT INTO workflow_sessions SELECT id,started,status,owner,body,workflow FROM runs
        WHERE status IN ('running','queued','waiting','paused')`)
      for (const row of this.db.prepare("SELECT body,workflow FROM runs WHERE status NOT IN ('running','queued','waiting','paused')").iterate()) {
        this.deliverRunResult(decode<Run>(row), JSON.parse(String(row.workflow)))
      }
      this.db.exec('DROP TABLE runs')
    }
  }

  chatSummaries(): ManagerSummary[] {
    const rows = this.db.prepare(`
      SELECT id, title, preview, updated AS updatedAt, status, json_extract(body, '$.workspacePath') AS workspacePath,
        CASE WHEN (body ->> '$.latestReplyId') IS NOT read_reply THEN body ->> '$.latestReplyId' END AS unreadReplyId,
        json_extract(body, '$.paused.manager') AS managerPaused,
        EXISTS (SELECT 1 FROM json_each(manager_chats.body, '$.messages') m
          JOIN current_sessions r ON r.id = m.value ->> '$.runId' WHERE r.status IN ('queued', 'running')) AS workflowRunning,
        json_extract(body, '$.projectOrigin') AS projectOrigin
      FROM manager_chats ORDER BY updated DESC, rowid DESC
    `).all()
    return rows.map(row => ({
      id: String(row.id),
      title: String(row.title),
      preview: String(row.preview),
      workflowRunning: Boolean(row.workflowRunning),
      ...(typeof row.unreadReplyId === 'string' && { unreadReplyId: row.unreadReplyId }),
      updatedAt: String(row.updatedAt),
      status: (row.managerPaused === 0 ? this.chat(String(row.id))?.status : undefined) ?? row.status as ManagerSummary['status'],
      ...(typeof row.workspacePath === 'string' && { workspacePath: row.workspacePath }),
      ...(typeof row.projectOrigin === 'string' && { projectOrigin: JSON.parse(row.projectOrigin) }),
    }))
  }

  // Keep project status polling independent of transcript, tool output and model history sizes on the wire.
  projectAgentRows() {
    const sql = `SELECT c.rowid AS sequence, c.id, c.title, c.updated AS updatedAt, c.status,
        c.body ->> '$.workspacePath' AS workspacePath, c.body ->> '$.activeRequestId' AS requestId,
        (c.body ->> '$.latestReplyId' IS NOT NULL AND (c.body ->> '$.latestReplyId') IS NOT c.read_reply) AS unread,
        CASE WHEN c.status = 'pending' THEN (SELECT substr(m.value ->> '$.text', 1, 300)
          FROM json_each(c.body, '$.messages') m WHERE m.value ->> '$.id' = c.body ->> '$.activeRequestId') END AS currentTask,
        c.body ->> '$.paused.manager' AS managerPaused,
        CASE WHEN c.body ->> '$.messages[#-1].kind' = 'question' THEN
          c.body ->> '$.messages[#-1].text' END AS question,
        (SELECT json_group_array(json_object('id', m.value ->> '$.runId', 'status', coalesce(r.status, m.value ->> '$.workflowStatus'),
          'finishedAt', CASE WHEN r.id IS NULL THEN coalesce(m.value ->> '$.workflowFinishedAt', m.value ->> '$.createdAt') ELSE r.body ->> '$.finishedAt' END,
          'savePending', m.value ->> '$.workflowSave' = 'pending'))
          FROM json_each(c.body, '$.messages') m LEFT JOIN current_sessions r ON r.id = m.value ->> '$.runId'
          WHERE r.id IS NOT NULL OR m.value ->> '$.workflowResult' IS NOT NULL) AS runs
      FROM manager_chats c WHERE c.body ->> '$.workspacePath' <> '' AND c.id NOT GLOB 'scheduled-*'
      ORDER BY c.updated DESC, c.rowid DESC`
    return this.db.prepare(sql).all().map(row => ({
      sequence: Number(row.sequence), unread: Boolean(row.unread), currentTask: row.currentTask as string | null,
      id: String(row.id), title: String(row.title), updatedAt: String(row.updatedAt), workspacePath: String(row.workspacePath),
      status: row.status as ManagerChat['status'], requestId: row.requestId as string | null,
      managerPaused: Boolean(row.managerPaused), question: row.question as string | null,
      runs: JSON.parse(String(row.runs)) as { id: string; status: Run['status']; finishedAt: string | null; savePending: number | null }[],
    }))
  }

  markChatRead(id: string, replyId: string): boolean {
    // A delayed receipt for an older snapshot must leave a newer reply unread.
    return this.db.prepare(`UPDATE manager_chats SET read_reply = ?
      WHERE id = ? AND body ->> '$.latestReplyId' = ?`).run(replyId, id, replyId).changes === 1
  }

  saveAttachment(id: string, bytes: Buffer) {
    const path = this.attachmentPath(id)
    if (existsSync(path)) return
    const temporary = path + '.' + process.pid + '.' + Date.now() + '.tmp'
    writeFileSync(temporary, bytes, { mode: 0o600 })
    renameSync(temporary, path)
  }

  attachment(id: string): Buffer {
    const path = this.attachmentPath(id)
    if (!existsSync(path)) throw new HttpError(404, '附件不存在。')
    return readFileSync(path)
  }

  attachmentPath(id: string) {
    if (!/^[a-f0-9]{64}$/.test(id)) throw new HttpError(404, '附件不存在。')
    return join(this.attachmentDirectory, id)
  }

  private migrateAttachments() {
    if (!this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'chat_attachments'").get()) return
    for (const row of this.db.prepare('SELECT id, bytes FROM chat_attachments').iterate()) {
      this.saveAttachment(String(row.id), Buffer.from(row.bytes as Uint8Array))
    }
    this.db.exec('DROP TABLE chat_attachments')
  }

  subagentReceipts(chat: string, workspace: string, recipient: string) {
    const prefix = '已在后台启动 subagent：'
    const rows = this.db.prepare(`SELECT result.value ->> '$.content[0].text' AS receipt
      FROM manager_model_steps AS step, json_each(step.body) AS result
      WHERE step.chat=? AND step.workspace=? AND step.recipient=?
      AND result.value ->> '$.role'='toolResult' AND result.value ->> '$.toolName'='spawn'
      AND result.value ->> '$.isError'=0`).all(chat, workspace, recipient)
    return new Set(rows.flatMap(({ receipt }) => typeof receipt === 'string' && receipt.startsWith(prefix) ? [receipt.slice(prefix.length)] : []))
  }

  saveModelStep(chat: string, userId: string, workspace: string, recipient: string, cost: number, body: string) {
    this.db.prepare('INSERT INTO manager_model_steps (chat,user_id,workspace,recipient,cost,body) VALUES (?,?,?,?,?,?)')
      .run(chat, userId, workspace, recipient, cost, body)
  }

  modelSteps(chat: string, userIds: string[], workspace: string, recipient: string, budget: number) {
    const steps = new Map<string, Message[][]>()
    let omitted = false
    if (!userIds.length) return { steps, omitted, remaining: budget }
    // Select sizes first. A large image from an older turn must not be materialized to enforce the budget.
    // Old and new rows store UTF-16 lengths less base64. Add UTF-8 expansion at read time.
    // SQLite counts Unicode code points, which gives a conservative extra byte for surrogate pairs.
    const rows = this.db.prepare(`SELECT rowid, user_id, cost + octet_length(body) - length(body) AS cost,
      octet_length(body) AS size FROM manager_model_steps
      WHERE chat=? AND workspace=? AND recipient=? AND user_id IN (SELECT value FROM json_each(?))
      ORDER BY rowid DESC`).iterate(chat, workspace, recipient, JSON.stringify(userIds))
    const fetch = this.db.prepare('SELECT body FROM manager_model_steps WHERE rowid=?')
    let bytesLeft = 12 * 1024 * 1024
    for (const row of rows) {
      // Keep a contiguous suffix. Skipping a newer read could present an obsolete value as the latest.
      if (Number(row.cost) > budget || Number(row.size) > bytesLeft) {
        omitted = true
        break
      }
      budget -= Number(row.cost)
      bytesLeft -= Number(row.size)
      const id = String(row.user_id)
      const list = steps.get(id) ?? []
      list.push(decode<Message[]>(fetch.get(row.rowid)!))
      steps.set(id, list)
    }
    for (const list of steps.values()) list.reverse()
    return { steps, omitted, remaining: budget }
  }

  saveContextText(chat: string, reply: string, request: string, items: Map<string, string[]>) {
    this.db.prepare(`INSERT INTO manager_context_text (chat,reply,request,body) VALUES (?,?,?,?)
      ON CONFLICT(chat,reply) DO UPDATE SET request=excluded.request, body=excluded.body`)
      .run(chat, reply, request, JSON.stringify(Object.fromEntries(items)))
  }

  contextItemText(chat: string, request: string, kind: string, name: string) {
    const row = this.db.prepare(`SELECT item.value AS body FROM manager_context_text, json_each(body) AS item
      WHERE chat=? AND request=? AND item.key=?`).get(chat, request, kind + '/' + name)
    if (row) return decode<string[]>(row)
  }

  forgetContextText(chat: string, replies: string[]) {
    this.db.prepare('DELETE FROM manager_context_text WHERE chat=? AND reply IN (SELECT value FROM json_each(?))')
      .run(chat, JSON.stringify(replies))
  }

  forgetModelSteps(chat: string, removed: string[]) {
    this.db.prepare('DELETE FROM manager_model_steps WHERE chat=? AND user_id IN (SELECT value FROM json_each(?))')
      .run(chat, JSON.stringify(removed))
  }

  deleteChat(id: string) {
    const activeRun = this.db.prepare(`SELECT 1 FROM manager_chats c, json_each(c.body, '$.messages') m
      JOIN current_sessions r ON r.id = m.value ->> '$.runId'
      WHERE c.id = ? AND r.status IN ('running', 'queued', 'waiting') LIMIT 1`).get(id)
    if (activeRun) throw new HttpError(409, '请先暂停正在执行的工作流，再删除对话。')
    this.db.prepare('DELETE FROM manager_context_text WHERE chat = ?').run(id)
    this.db.prepare('DELETE FROM manager_model_steps WHERE chat = ?').run(id)
    this.db.prepare('DELETE FROM manager_chats WHERE id = ?').run(id)
  }

  chat(id: string): ManagerChat | undefined {
    const row = this.db.prepare('SELECT body FROM manager_chats WHERE id = ?').get(id)
    if (!row) return
    const chat = decode<ManagerChat>(row)
    this.refreshWorkflowPause(chat)
    return chat
  }

  // A second service may answer a save prompt while the original service runs a turn.
  updateChatTranscript(chat: ManagerChat) {
    this.db.prepare('UPDATE manager_chats SET updated = ?, body = ?, preview = ? WHERE id = ?')
      .run(chat.updatedAt, JSON.stringify(chat), latestMessagePreview(chat.messages), chat.id)
  }

  private refreshWorkflowPause(chat: ManagerChat) {
    if (!chat.paused || chat.paused.manager) return
    const linked = chat.messages.flatMap(message => message.runId ? [message.runId] : [])
    const runs = this.db.prepare('SELECT id, status FROM current_sessions WHERE id IN (SELECT value FROM json_each(?))').all(JSON.stringify(linked))
    const held = new Set(runs.filter(run => run.status === 'paused').map(run => run.id))
    chat.paused.runIds = chat.paused.runIds.filter(id => held.has(id))
    if (!chat.paused.runIds.length) delete chat.paused
    if (chat.status === 'ready' || chat.status === 'paused') {
      const active = runs.some(run => ['running', 'queued', 'waiting'].includes(String(run.status)))
      chat.status = chat.paused && !active ? 'paused' : 'ready'
    }
  }

  saveChat(chat: ManagerChat) {
    this.refreshWorkflowPause(chat)
    this.db.prepare(`
      INSERT INTO manager_chats (id, title, updated, status, owner, body, preview) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET title=excluded.title, updated=excluded.updated,
        status=excluded.status, owner=excluded.owner, body=excluded.body, preview=excluded.preview
    `).run(chat.id, chat.title, chat.updatedAt, chat.status, chat.status === 'pending' ? process.pid : null, JSON.stringify(chat), latestMessagePreview(chat.messages))
  }
}
