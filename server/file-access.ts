import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { dirname, isAbsolute } from 'node:path'
import { desktopAccessLevel } from '../shared/file-access'
import type { AccessGrant, FileDecision, FileOperation, FileQuestion, PermissionMode } from '../shared/file-access'
import { HttpError } from './http'

interface Turn { chat: string; requestId: string; signal: AbortSignal; mode: () => PermissionMode; onChange?: () => void }
const turn = new AsyncLocalStorage<Turn>()
const pending = new Map<string, { chat: string; question: FileQuestion; finish: (choice: FileDecision) => void }>()
const grants = new Map<string, AccessGrant>()
// Codex-style app approvals are scoped to the machine, not the conversation:
// "session" lasts until the Alpha service restarts, "always" is persisted.
const desktopSessions = new Set<string>()

export interface AccessGrantStore {
  listAccessGrants(): AccessGrant[]
  saveAccessGrant(grant: AccessGrant): void
  deleteAccessGrant(id: string): void
}

let grantStore: AccessGrantStore | undefined

function validGrant(value: unknown): value is AccessGrant {
  if (!value || typeof value !== 'object') return false
  const grant = value as Partial<AccessGrant>
  if (typeof grant.id !== 'string' || typeof grant.chat !== 'string') return false
  if (grant.operation === 'desktop_access')
    return typeof grant.app === 'string' && /^[\w-]+(?:\.[\w-]+)+$/.test(grant.app) && grant.directory === grant.app &&
      grant.command === undefined && grant.background === undefined && grant.sandboxPermissions === undefined
  return typeof grant.directory === 'string' && isAbsolute(grant.directory) &&
    (grant.operation === 'read_file' || grant.operation === 'write_file' || grant.operation === 'run_terminal') &&
    grant.app === undefined &&
    (grant.command === undefined || typeof grant.command === 'string') &&
    (grant.background === undefined || typeof grant.background === 'boolean') &&
    (grant.sandboxPermissions === undefined || grant.sandboxPermissions === 'danger-full-access')
}

const desktopGrantKey = (app: string) => JSON.stringify(['desktop_access', app])

function grantKey(chat: string, action: AccessAction, directory: string) {
  return JSON.stringify([chat, capability(action.operation), directory, action.command, action.background, action.sandboxPermissions])
}

function storedGrantKey(grant: AccessGrant) {
  if (grant.operation === 'desktop_access') return desktopGrantKey(grant.app ?? '')
  return grantKey(grant.chat, { operation: grant.operation, target: grant.directory, directory: grant.directory,
    ...(grant.command !== undefined && { command: grant.command }),
    ...(grant.background !== undefined && { background: grant.background }),
    ...(grant.sandboxPermissions !== undefined && { sandboxPermissions: grant.sandboxPermissions }) }, grant.directory)
}

// Keep remembered grants in the local database, like the Codex approval store:
// "always" survives service restarts, while a revoked grant disappears at once.
export function attachAccessGrantStore(store?: AccessGrantStore) {
  grantStore = store
  grants.clear()
  desktopSessions.clear()
  if (!store) return
  for (const grant of store.listAccessGrants()) {
    if (validGrant(grant)) grants.set(storedGrantKey(grant), grant)
  }
}

export function accessGrants() {
  return [...grants.values()]
}

export function revokeAccessGrant(id: string) {
  for (const [key, grant] of grants) {
    if (grant.id === id) {
      grants.delete(key)
      grantStore?.deleteAccessGrant(id)
      return
    }
  }
  throw new HttpError(404, '授权已撤销或已失效。')
}

// Terminal writes outside the workspace are limited to folders the user has
// already approved for writing. Read grants do not widen the write sandbox.
export function terminalWriteRoots(chat: string) {
  return [...new Set([...grants.values()]
    .filter(grant => grant.chat === chat && grant.operation === 'write_file')
    .map(grant => grant.directory))]
}

export function terminalChat() {
  const scope = turn.getStore()
  if (!scope) throw new Error('终端需要 alpha 对话。')
  scope.signal.throwIfAborted()
  return scope.chat
}

// Each execution owns its pending approvals until its turn ends.
export async function withFileAccess<T>(chat: string, requestId: string, run: () => Promise<T>, mode: () => PermissionMode = () => 'ask', onChange?: () => void) {
  const controller = new AbortController()
  try { return await turn.run({ chat, requestId, mode, onChange, signal: controller.signal }, run) }
  finally { controller.abort() }
}
export function hasFileAccessContext() { return !!turn.getStore() }
export function fileQuestions(chat: string) {
  return [...pending.values()].filter(item => item.chat === chat).map(item => item.question)
}
export function decideFileAccess(chat: string, body: Record<string, unknown>) {
  const item = typeof body.id === 'string' && pending.get(body.id)
  if (!item || item.chat !== chat || item.question.requestId !== body.requestId ||
      item.question.operation !== body.operation || item.question.target !== body.target ||
      item.question.desktopScope !== body.desktopScope || item.question.provider !== body.provider || item.question.command !== body.command || item.question.background !== body.background ||
      item.question.windowsHostTerminal !== body.windowsHostTerminal ||
      item.question.sandboxPermissions !== body.sandboxPermissions || item.question.justification !== body.justification) {
    throw new HttpError(409, '授权请求已失效。')
  }
  const choice = body.choice
  if (choice !== 'once' && choice !== 'session' && choice !== 'always' && choice !== 'deny') throw new HttpError(400, '请选择授权方式。')
  if (choice === 'session' && item.question.operation !== 'desktop_access') throw new HttpError(400, '只有桌面应用可授予本会话权限。')
  if (item.question.operation === 'desktop_access' && (item.question.desktopScope || desktopAccessLevel(item.question.target) !== 'standard') &&
      (choice === 'always' || choice === 'session')) throw new HttpError(400, '该应用仅支持单次授权。')
  if (choice === 'always') {
    const question = item.question
    if (question.operation === 'desktop_access') {
      if (!grants.has(desktopGrantKey(question.target))) {
        const grant: AccessGrant = { id: randomUUID(), chat, directory: question.target, operation: 'desktop_access', app: question.target }
        grants.set(desktopGrantKey(question.target), grant)
        grantStore?.saveAccessGrant(grant)
      }
    } else {
      const directory = question.directory ?? question.target
      const key = grantKey(chat, question, directory)
      const grant: AccessGrant = { id: randomUUID(), chat, directory, operation: capability(question.operation),
        command: question.command, background: question.background, sandboxPermissions: question.sandboxPermissions }
      grants.set(key, grant)
      grantStore?.saveAccessGrant(grant)
      for (const other of pending.values()) {
        if (other !== item && other.chat === chat && other.question.operation !== 'desktop_access' && isGranted(chat, other.question)) other.finish('once')
      }
    }
  }
  if (choice === 'session') {
    desktopSessions.add(item.question.target)
  }
  item.finish(choice)
}
export async function authorizeFile(operation: FileOperation | 'grep', target: string, toolSignal?: AbortSignal) {
  // A recursive search must not grant read access to the search directory's parent.
  const action = operation === 'grep' ? { operation: 'read_file' as const, target, directory: target }
    : { operation, target, directory: dirname(target) }
  await authorizeOperation(action, toolSignal)
}

export function authorizeTerminal(cwd: string, command: string, signal?: AbortSignal, background = false,
  escalation?: { justification: string }) {
  return authorizeOperation({ operation: 'run_terminal', target: cwd, command, ...(background && { background }),
    ...(escalation && { sandboxPermissions: 'danger-full-access' as const, justification: escalation.justification }),
    ...(process.platform === 'win32' && { windowsHostTerminal: true }) }, signal)
}

// "always" and "session" approvals are reusable; a one-turn approval is not.
export async function requestDesktopAccess(app: string, provider: string, signal: AbortSignal, desktopScope?: FileQuestion['desktopScope']): Promise<void> {
  const scope = turn.getStore()
  if (!scope) throw new Error('桌面操作需要 alpha 对话。')
  if (!app.trim() || !provider.trim()) throw new Error('桌面授权需要应用名称和模型提供商。')
  const signalWithTurn = AbortSignal.any([scope.signal, signal])
  signalWithTurn.throwIfAborted()
  const level = desktopAccessLevel(app)
  if (level === 'blocked') throw new Error('无法操作系统身份验证窗口。')
  if (!desktopScope && level === 'standard' && (grants.has(desktopGrantKey(app)) || desktopSessions.has(app))) return
  return promptForAccess(scope.chat, { id: randomUUID(), requestId: scope.requestId, operation: 'desktop_access', target: app, provider, ...(desktopScope && { desktopScope }) },
    signalWithTurn)
}

type AccessAction = Omit<Exclude<FileQuestion, { operation: 'desktop_access' }>, 'id' | 'requestId'>

function capability(operation: AccessAction['operation']): AccessGrant['operation'] {
  if (operation === 'run_terminal') return operation
  return operation === 'write_file' || operation === 'edit_file' ? 'write_file' : 'read_file'
}

function isGranted(chat: string, action: AccessAction) {
  let directory = action.directory ?? action.target
  for (;;) {
    if (grants.has(grantKey(chat, action, directory))) return true
    const parent = dirname(directory)
    if (action.operation === 'run_terminal' || parent === directory) return false
    directory = parent
  }
}

async function authorizeOperation(action: AccessAction, toolSignal?: AbortSignal) {
  const scope = turn.getStore()
  if (!scope) throw new Error('Path is outside the workspace.')
  const signal = toolSignal ? AbortSignal.any([scope.signal, toolSignal]) : scope.signal
  signal.throwIfAborted()
  const mode = scope.mode()
  if (mode !== 'yolo' && !isGranted(scope.chat, action)) {
    await promptForAccess(scope.chat, { id: randomUUID(), requestId: scope.requestId, ...action }, signal)
  }
  return mode
}

async function promptForAccess(chat: string, question: FileQuestion, signal: AbortSignal) {
  signal.throwIfAborted()
  const changed = turn.getStore()?.onChange
  await new Promise<void>((resolve, reject) => {
    function clear() {
      pending.delete(question.id)
      changed?.()
      signal.removeEventListener('abort', cancel)
      clearTimeout(timer)
    }
    function cancel() { clear(); reject(new Error('授权请求已取消或超时。')) }
    const timer = setTimeout(cancel, 10 * 60_000)
    signal.addEventListener('abort', cancel, { once: true })
    pending.set(question.id, { chat, question, finish(choice) {
      clear()
      if (choice === 'deny') return reject(new Error('用户已拒绝本次操作。'))
      resolve()
    } })
    changed?.()
  })
  signal.throwIfAborted()
}
