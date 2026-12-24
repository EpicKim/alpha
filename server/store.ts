import { taskResult } from './a2a-result'
import { LocalState, type StateFile } from './local-state'
import { readSettings, settingsPath, lockSettings } from './switch-settings'
import { scriptNames } from './schedule-scripts'
import { JsonFiles } from './json-files'
import { runSummaryText } from '../shared/run-summary'
import { scheduleScope, type ScheduledTask } from '../shared/schedule'
import { capabilities } from '../shared/capabilities'
import { replyLanguageKey } from '../shared/alpha-settings'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import type { Message } from '@earendil-works/pi-ai/compat'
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
import { databasePath, resolveWorkspacePath } from './paths'
import { migrateWorkspacePaths } from './workspace-path-migration'

// Materialize only session IDs and statuses for joins with chat messages.
const sessionQuery = `WITH current_sessions AS MATERIALIZED (
  SELECT value->>'$.id' AS id, value->>'$.status' AS status, NULL AS body FROM json_each(?)
  UNION ALL SELECT id,status,body FROM finished_sessions WHERE expires > unixepoch())`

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

interface Session { run: Run; workflow: Workflow; owner: number }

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

// Only the elected service opens the store. Finish SQLite's WAL checkpoint before renaming its file.
function openDatabase(directory: string) {
  const path = databasePath(directory)
  const previous = join(directory, 'workflows.sqlite')
  if (existsSync(previous)) {
    if (['', '-wal', '-shm', '-journal'].some(suffix => existsSync(path + suffix))) {
      throw new Error(`迁移主数据库时发现同名目标文件，请检查 ${path}`)
    }
    const db = new DatabaseSync(previous)
    try {
      const mode = db.prepare('PRAGMA journal_mode = DELETE').get()?.journal_mode
      if (mode !== 'delete') throw new Error(`无法完成旧数据库的日志写入：${previous}`)
    } finally { db.close() }
    renameSync(previous, path)
  }
  return new DatabaseSync(path)
}

export class Store {
  private readonly db: DatabaseSync
  private readonly attachmentDirectory: string

  private readonly json = new JsonFiles()
  private readonly state: LocalState
  private settingsRelease?: () => void
  private get flags() { return readSettings(this.json, this.directory) }
  private setFlag(key: string, enabled: boolean) {
    this.writeDefinition(() => {
      this.settingsRelease ??= lockSettings(this.directory)
      const flags = this.flags
      if (enabled) flags.add(key)
      else flags.delete(key)
      this.json.stage(settingsPath(this.directory), [...flags].sort())
    })
  }
  private get refsPath() { return join(this.directory, 'project-workflow-references.json') }
  private get references() { return new Map(this.json.read<[string, ProjectReference][]>(this.refsPath) ?? []) }
  private writing = false
  private readonly files = new WorkflowFiles()
  private readonly globalDirectory: string

  constructor(
    readonly directory: string,
    seeds: Workflow[],
  ) {
    this.state = new LocalState(directory, this.json)
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    const attachmentDirectory = join(directory, 'attachments')
    mkdirSync(attachmentDirectory, { recursive: true, mode: 0o700 })
    this.attachmentDirectory = realpathSync.native(attachmentDirectory)
    attachmentDirectories.add(this.attachmentDirectory)
    this.globalDirectory = join(directory, 'workflows')
    this.db = openDatabase(directory)
    this.db.function('workspace_key', { deterministic: true }, value => workspaceKey(typeof value === 'string' ? value : ''))
    this.db.exec(`
      PRAGMA trusted_schema = OFF;
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      PRAGMA temp_store = MEMORY;
      CREATE TEMP TABLE finished_sessions (id TEXT PRIMARY KEY, started TEXT, status TEXT, body TEXT, workflow TEXT, expires INTEGER);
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
      CREATE INDEX IF NOT EXISTS manager_steps ON manager_model_steps(chat, workspace, recipient, user_id);
      CREATE INDEX IF NOT EXISTS manager_steps_recent ON manager_model_steps(chat, workspace, recipient);
      CREATE INDEX IF NOT EXISTS manager_updated ON manager_chats(updated DESC);
    `)
    this.db.exec('BEGIN IMMEDIATE')
    this.writing = true
    try {
      this.settingsRelease = lockSettings(directory)
      this.recoverFiles()
      this.importLocalState()
      // Old chat migrations use this transient set of version markers during startup.
      this.db.exec('CREATE TEMP TABLE settings (key TEXT PRIMARY KEY)')
      const insertFlag = this.db.prepare('INSERT INTO temp.settings VALUES (?)')
      for (const key of this.flags) insertFlag.run(key)
      const lastChoice = this.preferredModelChoice
      const history = this.workspaceHistory.history
      for (const path of ['', scheduleScope, ...(history?.paths ?? []), ...(history?.trashedPaths ?? [])]) this.seedWorkspaceChoice(path, lastChoice)
      this.migrateAttachments()
      const existing = Boolean(this.db.prepare("SELECT key FROM settings WHERE key = 'seeded'").get())
      // A missing initialization flag in an installed workspace must never switch Ask to YOLO.
      if (!existing && Number(this.db.prepare('PRAGMA user_version').get()!.user_version) > 0)
        throw new Error(`请恢复包含 seeded 标记的设置文件：${settingsPath(directory)}`)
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
      for (const id of Object.keys(capabilities))
        mergeSwitch.run('disabled-tool:' + id, 'disabled-capability:alpha:' + id, 'disabled-capability:subagent:' + id)
      this.migrateStorage()
      restoreToolErrors(this.db)
      renameBrowserActivities(this.db)
      if (!existing && seeds.length) this.files.edit(this.globalDirectory, saved => saved.length ? saved : seeds)
      if (!existing) this.db.exec("INSERT INTO settings (key) VALUES ('seeded'), ('manager-yolo'), ('windows-host-terminal')")
      this.json.stage(settingsPath(directory), this.db.prepare('SELECT key FROM temp.settings ORDER BY key').all().map(row => row.key))
      this.db.exec('DROP TABLE temp.settings')
      for (const { run, owner } of this.activeSessions()) {
        if (['running', 'queued'].includes(run.status) && !ownerAlive(owner))
          this.saveRun(interrupted(run, '服务已停止，运行中断。'))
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
      this.json.commitWithDatabase(this.directory, this.db, () => this.files.commit(() => this.db.exec('COMMIT')))
    } catch (error) {
      this.db.exec('ROLLBACK')
      this.db.close()
      throw error
    } finally {
      this.settingsRelease?.()
      this.settingsRelease = undefined
      this.writing = false
      this.json.clear()
      this.files.release()
    }
  }

  close() {
    this.db.close()
  }

  get preferredModelChoice(): ManagerChoice | undefined {
    return this.state.entries<ManagerChoice>('manager-preferences')['model-choice']
  }

  get workspaceHistory(): { revision: number; history: WorkspaceHistory | null } {
    const snapshot = this.state.entries<{ revision: number; history: WorkspaceHistory }>('manager-preferences')['workspace-history']
    return snapshot ? { revision: snapshot.revision, history: decodeHistory(snapshot.history) } : { revision: 0, history: null }
  }

  get clientPreferences(): Record<string, string> {
    return { ...this.state.entries<string>('client-preferences') }
  }

  saveClientPreferences(values: unknown) {
    if (!values || typeof values !== 'object' || Array.isArray(values))
      throw new HttpError(400, '客户端偏好格式无效。')
    return this.transaction(() => {
      for (const [key, value] of Object.entries(values)) {
        if (!key.startsWith('alpha.') || (value !== null && typeof value !== 'string'))
          throw new HttpError(400, '客户端偏好键或值无效。')
        this.state.set('client-preferences', key, value ?? undefined)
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
          this.state.set('client-preferences', replyLanguageKey(path))
          this.state.set('manager-preferences', 'model-choice:' + workspaceKey(path))
        }
      }
      const snapshot = { revision: revision + 1, history }
      this.state.set('manager-preferences', 'workspace-history', snapshot)
      return snapshot
    })
  }

  renameWorkspace(source: string, target: string) {
    return this.writeDefinition(() => migrateWorkspacePaths(this.db, this.state, this.workspaceHistory, source, target, migrate => {
      for (const { run, workflow } of this.activeSessions()) {
        if ((run.directory && migrate(run.directory) !== run.directory) || (workflow.workspacePath && migrate(workflow.workspacePath) !== workflow.workspacePath))
          throw new HttpError(409, '请先结束 Agent 的任务，再重命名。')
      }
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
    this.writeDefinition(() => {
      const key = 'model-choice:' + workspaceKey(path)
      if (!Object.hasOwn(this.state.entries('manager-preferences'), key)) this.state.set('manager-preferences', key, choice ?? null)
    })
  }

  workspaceChoice(path: string): ManagerChoice | undefined {
    const prefs = this.state.entries<ManagerChoice | null>('manager-preferences'), key = 'model-choice:' + workspaceKey(path)
    return Object.hasOwn(prefs, key) ? prefs[key] ?? undefined : this.preferredModelChoice
  }

  setWorkspaceChoice(path: string, choice: ManagerChoice) {
    this.writeDefinition(() => {
      this.state.set('manager-preferences', 'model-choice:' + workspaceKey(path), choice)
      this.setPreferredModelChoice(choice)
    })
  }

  setPreferredModelChoice(choice: ManagerChoice) {
    this.writeDefinition(() => this.state.set('manager-preferences', 'model-choice', choice))
  }

  get chatCleanupRetentionDays(): number {
    const value = this.state.entries<number>('manager-preferences')['chat-cleanup-retention-days']
    return Number.isInteger(value) && value >= 1 ? value : 7
  }

  setChatCleanupRetentionDays(value: unknown): number {
    if (!Number.isInteger(value) || (value as number) < 1 || (value as number) > 3650)
      throw new HttpError(400, '会话保留天数必须是 1 到 3650 之间的整数。')
    this.writeDefinition(() => this.state.set('manager-preferences', 'chat-cleanup-retention-days', value))
    return value as number
  }

  get permissionMode(): PermissionMode { return this.flags.has('manager-yolo') ? 'yolo' : 'ask' }
  get rtkEnabled() { return this.flags.has('rtk-enabled') }
  setRtkEnabled(enabled: boolean) { this.setFlag('rtk-enabled', enabled) }
  get windowsHostTerminal() { return this.flags.has('windows-host-terminal') }
  setWindowsHostTerminal(enabled: boolean) { this.setFlag('windows-host-terminal', enabled) }
  setPermissionMode(mode: unknown): PermissionMode {
    if (mode !== 'yolo' && mode !== 'ask') throw new HttpError(400, '请选择 Ask 或 YOLO。')
    this.setFlag('manager-yolo', mode === 'yolo')
    return mode
  }

  listAccessGrants(): AccessGrant[] { return Object.values(this.state.entries<AccessGrant>('access-grants')) }
  saveAccessGrant(grant: AccessGrant) { this.writeDefinition(() => this.state.set('access-grants', grant.id, grant)) }
  deleteAccessGrant(id: string) { this.writeDefinition(() => this.state.set('access-grants', id)) }

  private recoverFiles() {
    this.json.recover(this.directory, this.db, () => { this.settingsRelease ??= lockSettings(this.directory) })
  }

  /** Keep related writes indivisible. The callback must complete synchronously. */
  transaction<T>(write: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    this.writing = true
    try {
      this.recoverFiles()
      const result = write()
      this.json.commitWithDatabase(this.directory, this.db, () => this.files.commit(() => this.db.exec('COMMIT')))
      return result
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    } finally {
      this.settingsRelease?.()
      this.settingsRelease = undefined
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

  private sessionPath(id: string) {
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(id)) throw new HttpError(400, '运行 ID 无效。')
    return join(this.directory, 'workflow-sessions', id + '.json')
  }

  private session(id: string) { return this.json.read<Session>(this.sessionPath(id)) }
  private activeSessions() {
    return this.json.paths(join(this.directory, 'workflow-sessions')).flatMap(path => this.json.read<Session>(path) ?? [])
  }

  runs(): Run[] {
    const finished = this.db.prepare('SELECT body FROM finished_sessions WHERE expires > unixepoch()').all().map(decode<Run>)
    return [...this.activeSessions().map(session => session.run), ...finished].sort((a, b) => b.startedAt.localeCompare(a.startedAt))
  }

  run(id: string): Run {
    const active = this.session(id)
    if (active) return active.run
    const row = this.db.prepare('SELECT body FROM finished_sessions WHERE id=? AND expires > unixepoch()').get(id)
    if (!row) throw new HttpError(404, '这次工作流执行已结束或不存在。')
    return decode<Run>(row)
  }

  createRun(run: Run, workflow: Workflow) {
    this.writeDefinition(() => {
      if (this.hasRun(run.id)) throw new HttpError(409, '运行 ID 已存在。')
      this.json.stage(this.sessionPath(run.id), { run, workflow, owner: process.pid })
    })
  }

  runWorkflow(id: string): Workflow {
    const active = this.session(id)
    if (active) return active.workflow
    const row = this.db.prepare('SELECT workflow AS body FROM finished_sessions WHERE id=? AND expires > unixepoch()').get(id)
    if (!row) throw new HttpError(404, '这次工作流执行已结束或不存在。')
    return decode<Workflow>(row)
  }

  saveRun(run: Run) {
    this.writeDefinition(() => {
      const workflow = this.runWorkflow(run.id)
      if (!run.finishedAt) {
        this.json.stage(this.sessionPath(run.id), { run, workflow, owner: process.pid })
        return
      }
      this.deliverRunResult(run, workflow)
      this.db.exec('DELETE FROM finished_sessions WHERE expires <= unixepoch()')
      this.db.prepare('INSERT OR REPLACE INTO finished_sessions VALUES (?,?,?,?,?,unixepoch()+300)')
        .run(run.id, run.startedAt, run.status, JSON.stringify(run), JSON.stringify(workflow))
      this.json.stage(this.sessionPath(run.id))
    })
  }

  hasRun(id: string) {
    return !!this.session(id) || !!this.db.prepare('SELECT 1 FROM finished_sessions WHERE id=? AND expires > unixepoch()').get(id)
  }

  private deliverRunResult(run: Run, workflow: Workflow) {
    const submission = this.a2aByRun(run.id)
    if (submission) {
      submission.result = taskResult(run, submission, Number.MAX_SAFE_INTEGER, this)
      this.state.set('a2a-submissions', run.id, submission)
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
    const sameMessage = (entry: A2ASubmission) => entry.workflowId === workflowId && entry.message.messageId === messageId
    return Object.values(this.state.entries<A2ASubmission>('a2a-submissions')).find(sameMessage)
      ?? this.state.entries<A2AReply>('a2a-replies')[JSON.stringify([workflowId, messageId])]
  }

  a2aByRun(id: string): A2ASubmission | undefined {
    return this.state.entries<A2ASubmission>('a2a-submissions')[id]
  }

  a2aState(id: string) {
    return this.writeDefinition(() => {
      const submission = this.a2aByRun(id)
      if (submission) return { submission, run: this.session(id)?.run }
    })
  }

  addA2ASubmission(submission: A2ASubmission, messageId: string): boolean {
    return this.writeDefinition(() => {
      if (this.a2aByMessage(submission.workflowId, messageId)) return false
      if (this.a2aByRun(submission.runId)) throw new HttpError(409, '运行 ID 已存在。')
      this.state.set('a2a-submissions', submission.runId, submission)
      return true
    })
  }

  a2aReplies(id: string): A2AReply[] {
    return Object.values(this.state.entries<A2AReply>('a2a-replies')).filter(reply => reply.runId === id)
  }

  addA2AReply(submission: A2AReply, messageId: string) {
    return this.writeDefinition(() => {
      if (this.a2aByMessage(submission.workflowId, messageId)) return false
      this.state.set('a2a-replies', JSON.stringify([submission.workflowId, messageId]), submission)
      return true
    })
  }

  scheduleDirectory(id: string) {
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(id)) throw new HttpError(400, '任务 ID 无效。')
    return join(this.directory, 'schedules', id)
  }
  private schedulePath(id: string) {
    return this.scheduleDirectory(id) + '.json'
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
    let record: (Omit<ScheduledTask, 'scripts'> & { scripts?: string[] }) | undefined
    try { record = this.json.read<typeof record>(path) } catch (error) {
      if (error instanceof SyntaxError) throw new HttpError(409, `定时任务 JSON 格式无效：${path}`)
      throw error
    }
    if (record === undefined) return
    if (record?.id !== id) throw new HttpError(409, `任务 ID 与文件名不一致：${path}`)
    const { scripts: names, ...definition } = record
    const task: ScheduledTask = definition
    if (names !== undefined) {
      task.scripts = scriptNames(names).map(name => ({ name, content: this.json.readText(join(this.scheduleDirectory(id), name)) ?? '' }))
    }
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
  saveSchedule(task: ScheduledTask, previousScripts?: ScheduledTask['scripts']) {
    this.writeDefinition(() => {
      const { scripts = [], ...definition } = task
      const names = scriptNames(scripts.map(script => script.name))
      const directory = this.scheduleDirectory(task.id)
      // Only the editor writes scripts. Advancing a slot or pausing must never rewrite files.
      if (previousScripts) {
        const before = new Map(previousScripts.map(script => [script.name, script.content]))
        const after = new Map(scripts.map(script => [script.name, script.content]))
        for (const name of new Set([...before.keys(), ...after.keys()])) {
          if (before.get(name) === after.get(name)) continue
          const path = join(directory, name)
          const current = this.json.readText(path)
          if (current !== before.get(name) && !(current === undefined && before.get(name) === ''))
            throw new HttpError(409, `脚本文件已更改或已存在：${name}`)
          this.json.stageText(path, after.get(name))
        }
      }
      this.json.stage(this.schedulePath(task.id), { ...definition, scripts: names.length ? names : undefined })
    })
  }
  deleteSchedule(id: string) {
    this.writeDefinition(() => {
      for (const script of this.schedule(id)?.scripts ?? []) this.json.stageText(join(this.scheduleDirectory(id), script.name))
      this.json.stage(this.schedulePath(id))
    })
  }

  private importSession(row: Row) {
    const run = decode<Run>(row), workflow = JSON.parse(String(row.workflow)) as Workflow
    const path = this.sessionPath(String(row.id))
    if (run.id !== row.id || run.status !== row.status) throw new Error(`工作流断点无效：${row.id}`)
    const session = { run, workflow, owner: Number(row.owner) }
    const existing = this.json.read<Session>(path)
    if (existing && !isDeepStrictEqual(existing, session)) throw new Error(`工作流断点迁移冲突：${path}`)
    this.json.stage(path, session)
  }

  private importLocalState() {
    const has = (table: string) => this.db.prepare("SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name=?").get(table)
    if (has('settings')) {
      const flags = this.db.prepare('SELECT key FROM main.settings ORDER BY key').all().map(row => String(row.key))
      const path = settingsPath(this.directory)
      const previous = this.json.read<string[]>(path)
      if (previous && !isDeepStrictEqual(previous, flags)) throw new Error(`设置迁移冲突：${path}`)
      this.json.stage(path, flags)
      this.db.exec('DROP TABLE main.settings')
    }
    const imports: [string, StateFile, (row: Row) => [string, unknown]][] = [
      ['manager_preferences', 'manager-preferences', row => [String(row.key), decode(row)]],
      ['client_preferences', 'client-preferences', row => [String(row.key), row.value ?? undefined]],
      ['access_grants', 'access-grants', row => [String(row.id), decode(row)]],
      ['a2a_submissions', 'a2a-submissions', row => [String(row.run), decode(row)]],
      ['a2a_replies', 'a2a-replies', row => [JSON.stringify([row.workflow, row.message]), decode(row)]],
    ]
    for (const [table, file, entry] of imports) {
      if (!has(table)) continue
      for (const row of this.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).iterate()) this.state.import(file, ...entry(row))
      this.db.exec(`DROP TABLE ${table}`)
    }
    if (has('workflow_sessions')) {
      for (const row of this.db.prepare('SELECT * FROM workflow_sessions').iterate()) this.importSession(row)
      this.db.exec('DROP TABLE workflow_sessions')
    }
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
      for (const row of this.db.prepare("SELECT * FROM runs WHERE status IN ('running','queued','waiting','paused')").iterate()) this.importSession(row)
      for (const row of this.db.prepare("SELECT body,workflow FROM runs WHERE status NOT IN ('running','queued','waiting','paused')").iterate()) {
        this.deliverRunResult(decode<Run>(row), JSON.parse(String(row.workflow)))
      }
      this.db.exec('DROP TABLE runs')
    }
  }

  private readonly statusCache = new Map<string, { version: string; id: string; status: Run['status'] }>()
  private sessionStatuses() {
    const paths = new Set(this.json.paths(join(this.directory, 'workflow-sessions')))
    for (const path of this.statusCache.keys()) if (!paths.has(path)) this.statusCache.delete(path)
    const statuses = []
    for (const path of paths) {
      // Atomic file replacement changes the inode. Avoid reading full tool histories on every sidebar poll.
      const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false })
      const version = `${stat?.ino}:${stat?.ctimeNs}`
      let entry = this.statusCache.get(path)
      if (!entry || entry.version !== version || this.json.changed(path)) {
        const session = this.json.read<Session>(path)
        if (!session) continue
        entry = { version, id: session.run.id, status: session.run.status }
        if (!this.json.changed(path)) this.statusCache.set(path, entry)
      }
      statuses.push({ id: entry.id, status: entry.status })
    }
    return JSON.stringify(statuses)
  }

  chatSummaries(): ManagerSummary[] {
    const rows = this.db.prepare(`${sessionQuery}
      SELECT id, title, preview, updated AS updatedAt, status, json_extract(body, '$.workspacePath') AS workspacePath,
        CASE WHEN (body ->> '$.latestReplyId') IS NOT read_reply THEN body ->> '$.latestReplyId' END AS unreadReplyId,
        json_extract(body, '$.paused.manager') AS managerPaused,
        EXISTS (SELECT 1 FROM json_each(manager_chats.body, '$.messages') m
          JOIN current_sessions r ON r.id = m.value ->> '$.runId' WHERE r.status IN ('queued', 'running')) AS workflowRunning,
        json_extract(body, '$.projectOrigin') AS projectOrigin
      FROM manager_chats ORDER BY updated DESC, rowid DESC
    `).all(this.sessionStatuses())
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
    const sql = `${sessionQuery} SELECT c.rowid AS sequence, c.id, c.title, c.updated AS updatedAt, c.status,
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
    return this.db.prepare(sql).all(this.sessionStatuses()).map(row => ({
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

  saveModelStep(chat: string, userId: string, workspace: string, recipient: string, cost: number, body: string, kind: 'tools' | 'answer' = 'tools') {
    this.db.prepare('INSERT INTO manager_model_steps (chat,user_id,workspace,recipient,cost,body) VALUES (?,?,?,?,?,?)')
      .run(chat, userId, workspace, kind === 'answer' ? 'answer:' + recipient : recipient, cost, body)
  }

  // Keep a cut between complete batches across requests. Only row numbers are
  // cached here. Every read still checks chat, workspace, recipient and owners.
  private historyCuts = new Map<string, { first: number; budget: number }>()

  modelSteps(chat: string, userIds: string[], workspace: string, recipient: string, budget: number, kind: 'tools' | 'answer' = 'tools') {
    const steps = new Map<string, Message[][]>()
    let omitted = false
    if (!userIds.length) return { steps, omitted, remaining: budget }
    // Select sizes first. A large image from an older turn must not be materialized to enforce the budget.
    // Tool batches need UTF-8 expansion over their stored UTF-16 lengths. For
    // answers we already store the byte cost beyond the public transcript.
    const cost = kind === 'answer' ? 'cost' : 'cost + octet_length(body) - length(body)'
    const rows = this.db.prepare(`SELECT rowid, user_id, ${cost} AS cost,
      octet_length(body) AS size FROM manager_model_steps
      WHERE chat=? AND workspace=? AND recipient=? AND user_id IN (SELECT value FROM json_each(?))
      ORDER BY rowid DESC`).iterate(chat, workspace, kind === 'answer' ? 'answer:' + recipient : recipient, JSON.stringify(userIds))
    const fetch = this.db.prepare('SELECT body FROM manager_model_steps WHERE rowid=?')
    const key = JSON.stringify([chat, workspace, recipient])
    const limit = budget
    const byteLimit = 12 * 1024 * 1024
    let bytesLeft = byteLimit
    let cut = kind === 'tools' ? this.historyCuts.get(key) : undefined
    if (cut && limit > cut.budget * 1.25) {
      this.historyCuts.delete(key)
      cut = undefined
    }
    const selected = []
    for (const row of rows) {
      // Keep a contiguous suffix. Skipping a newer read could present an obsolete value as the latest.
      if (cut && Number(row.rowid) < cut.first) {
        omitted = true
        break
      }
      if (Number(row.cost) > budget || Number(row.size) > bytesLeft) {
        omitted = true
        if (kind === 'tools' && limit >= 32000 && selected.length > 1) {
          // Free a quarter of the window at once rather than losing a batch
          // on every append. Always retain the newest batch if it fits.
          while (selected.length > 1 && (budget < limit / 4 || bytesLeft < byteLimit / 4)) {
            const dropped = selected.pop()!
            budget += Number(dropped.cost)
            bytesLeft += Number(dropped.size)
          }
          this.historyCuts.set(key, { first: Number(selected.at(-1)!.rowid), budget: limit })
          if (this.historyCuts.size > 256) this.historyCuts.delete(this.historyCuts.keys().next().value!)
        }
        break
      }
      budget -= Number(row.cost)
      bytesLeft -= Number(row.size)
      selected.push(row)
    }
    for (const row of selected) {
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
    this.resetHistoryCuts(chat)
    this.db.prepare('DELETE FROM manager_model_steps WHERE chat=? AND user_id IN (SELECT value FROM json_each(?))')
      .run(chat, JSON.stringify(removed))
  }

  private resetHistoryCuts(chat: string) {
    for (const key of this.historyCuts.keys()) if (JSON.parse(key)[0] === chat) this.historyCuts.delete(key)
  }

  oldChatIds(before: number): string[] {
    return this.db.prepare(`${sessionQuery} SELECT id FROM manager_chats
      WHERE status <> 'pending' AND updated <> '' AND updated < ?
      AND NOT EXISTS (SELECT 1 FROM json_each(manager_chats.body, '$.messages') m
        JOIN current_sessions r ON r.id = m.value ->> '$.runId'
        WHERE r.status IN ('queued', 'running', 'waiting'))`).all(this.sessionStatuses(), new Date(before).toISOString())
      .map(row => String(row.id))
  }

  deleteChat(id: string) {
    const activeRun = this.db.prepare(`${sessionQuery} SELECT 1 FROM manager_chats c, json_each(c.body, '$.messages') m
      JOIN current_sessions r ON r.id = m.value ->> '$.runId'
      WHERE c.id = ? AND r.status IN ('running', 'queued', 'waiting') LIMIT 1`).get(this.sessionStatuses(), id)
    if (activeRun) throw new HttpError(409, '请先暂停正在执行的工作流，再删除对话。')
    this.db.prepare('DELETE FROM manager_context_text WHERE chat = ?').run(id)
    this.resetHistoryCuts(id)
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
    const runs = this.db.prepare(`${sessionQuery} SELECT id, status FROM current_sessions WHERE id IN (SELECT value FROM json_each(?))`).all(this.sessionStatuses(), JSON.stringify(linked))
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
