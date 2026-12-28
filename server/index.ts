import { scheduleScope } from '../shared/schedule'
import { startModelsDevCatalog } from './models-dev.js'
import { deleteSchedule, pauseSchedule, saveSchedule, editSchedule, scheduleSummary, scheduleView, startScheduler } from './scheduler'
import { randomBytes, randomUUID } from 'node:crypto'
import { automaticImageRoute, canOfferImageTool } from './image-route.js'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { ViteDevServer } from 'vite'
import { isCustomSource, isSource, type Discovery } from '../shared/types'
import { seedWorkflows } from '../shared/seed'
import { resolveManagerChoice, type ManagerChoice } from '../shared/manager-models'
import { egoInstallChat, egoInstallRequest } from '../shared/ego-dependency'
import { dependencyPlanner, detectEgo, installingEgo } from './ego-dependency'
import { changeRtk, configureRtk, readRtkStatus } from './rtk'
import { managerModels, managerTurnChoice } from './manager-models'
import { A2AServer } from './a2a-server'
import { configurePi, discoverAgents, executeAgent, managerSkills, saveStartupImportMessage } from './agents'
import { importLocalProvidersIfNeeded, readCatalog, readPiConfig, fetchProviderModels, refreshProviderModels, removeProvider, saveCustomProvider, setEnabledModels, setDefaultSource, setImageRoute } from './agents-config'
import { HttpError, json, readObject, serveDist, validateRequest } from './http'
import { configureWindowsTerminal, sandboxUnavailable } from './command-sandbox'
import type { ManagerPermissions } from '../shared/file-access'
import { shutdownTerminals, stopTerminalJob, terminalJobs, terminalLog } from './terminal-jobs'
import { accessGrants, attachAccessGrantStore, decideFileAccess, fileQuestions, revokeAccessGrant } from './file-access'
import { computerUsePermissions, openComputerUseSettings } from './computer-use-permissions'
import { prepareDesktopOverlay } from './desktop-native'
import { shutdownMcp } from './mcp'
import { capabilitySettings, updateCapability } from './capability-settings'
import { mcpRequest } from './mcp-http'
import { gitSnapshot } from './git-changes'
import { gitMediaRequest } from './git-media'
import { Manager } from './manager'
import { mediaRequest } from './media'
import { managerPreview } from './manager-preview'
import { memorySettingsRoute } from '../shared/memory-settings.js'
import { memorySettingsRequest } from './memory-settings-http.js'
import { assignSubagentAliases } from './manager-planner'
import { createProjectDirectory } from './project-initialization'
import { browseWorkspace, dataDirectory, listWorkspaceEntries, resolveWorkspacePath } from './paths'
import { purgeWorkspaceTrash } from './workspace-trash'
import { renameWorkspace } from './workspace-rename'
import { changeWorkspaceEntry, revealWorkspaceEntry } from './workspace-entries'
import { Runner } from './runner'
import { workflowSupervisor } from './workflow-supervisor'
import { streamRun } from './run-events'
import { deleteSkill, skillCatalog, skillSettings, updateSkillSetting } from './skills'
import { projectAgentQuery } from './project-agent-query'
import { Store } from './store'
import { SharedRuntime } from './shared-runtime'
import { parseWorkflow, stringField } from './workflow'

const desktop = process.argv.includes('--desktop') && typeof process.send === 'function'
const production = process.argv.includes('--production')
if (production && !desktop) throw new Error('Release requires the Alpha desktop app.')
const desktopToken = production ? randomBytes(32).toString('hex') : undefined
const port = production ? Number(process.env.PORT ?? 4317) : 5566
if (!Number.isInteger(port) || port < 1 || port > 65535)
  throw new Error('PORT 应为 1 至 65535 的整数。')
const projectRoot = process.env.ALPHA_PROJECT_ROOT ?? fileURLToPath(new URL('../', import.meta.url))
const dist = join(projectRoot, 'dist')
let store: Store
let runner: Runner
let stopScheduler: () => void
let manager: Manager
let a2a: A2AServer
let startupImport: Discovery['startupImport']
const continueChatId = process.env.ALPHA_CONTINUE_CHAT_ID
if (continueChatId !== undefined && !/^[A-Za-z0-9_-]{1,128}$/.test(continueChatId))
  throw new Error('ALPHA_CONTINUE_CHAT_ID 不是有效的聊天 ID。')
async function autoImportProviders() {
  const sources = await importLocalProvidersIfNeeded().catch(() => {
    console.warn('无法自动导入本机供应商，请检查供应商配置和目录权限。')
    return []
  })
  if (sources.length) {
    startupImport = { id: randomUUID(), sources }
    await saveStartupImportMessage(store, startupImport)
  }
}

async function openRuntime() {
  store = new Store(dataDirectory(), seedWorkflows)
  try {
    startupImport = undefined
    await startModelsDevCatalog()
    await autoImportProviders()
    attachAccessGrantStore(store)
    configureRtk(() => store.rtkEnabled)
    configureWindowsTerminal(() => store.windowsHostTerminal)
    runner = new Runner(store, executeAgent, workflowSupervisor)
    manager = new Manager(store, runner, dependencyPlanner)
    a2a = new A2AServer(store, runner)
    stopScheduler = startScheduler(store, manager)
  } catch (error) { store.close(); throw error }
}
let vite: ViteDevServer | undefined

async function currentManagerModels() {
  return managerModels(await discoverAgents(false))
}

async function requestedManagerChoice(value: unknown) {
  const requested = value as Partial<ManagerChoice> | null
  const choice = resolveManagerChoice(await currentManagerModels(), requested)
  if (!requested || requested.model !== choice.model || (requested.source && requested.source !== choice.source)
    || (requested.agent && requested.agent !== choice.agent)) {
    throw new HttpError(400, '所选 alpha 模型已不可用，请刷新并重新选择。')
  }
  return choice
}

async function api(req: IncomingMessage, res: ServerResponse, url: URL) {
  const { pathname } = url
  const method = req.method
  const [, , resource, id, action, ...rest] = pathname.split('/')
  if (resource === 'schedules' && id && action === 'run' && !rest.length && method === 'POST') {
    const { revision, requestId } = await readObject(req)
    const { chat, created } = manager.runScheduleNow(id, revision, requestId)
    return json(res, created ? 201 : 200, chat)
  }
  if (resource === 'schedules' && id && action === 'pause' && !rest.length && method === 'POST')
    return json(res, 200, scheduleSummary(pauseSchedule(store, id, (await readObject(req)).revision)))
  if (resource === 'schedules' && !action && !rest.length) {
    if (method === 'GET') return json(res, 200, id ? editSchedule(store, id) : store.schedules().map(task => scheduleSummary(scheduleView(task))))
    if ((!id && method === 'POST') || (id && method === 'PUT')) {
      const body = await readObject(req)
      const choice = await requestedManagerChoice(body.modelChoice)
      return json(res, id ? 200 : 201, scheduleSummary(saveSchedule(store, body, choice, id)))
    }
    if (id && method === 'DELETE') {
      deleteSchedule(store, id, (await readObject(req)).revision)
      return json(res, 200, {})
    }
    throw new HttpError(405, '不支持此请求方法。')
  }
  if (resource === 'manager' && id === 'agents') return json(res, 200, await projectAgentQuery(store, method, url))
  if (resource === 'mcp') return mcpRequest(req, res, pathname)
  if (pathname === '/api/media') {
    // Relative media resolves against the chat workspace, then the project itself.
    const chat = url.searchParams.get('chat')
    const workspace = chat ? manager.workspaceFor(manager.get(chat)) : undefined
    return mediaRequest(req, res, url, workspace, projectRoot)
  }
  if (pathname === '/api/manager/dependencies/rtk') {
    if (method === 'GET') return json(res, 200, await readRtkStatus(store))
    if (method === 'POST') return json(res, 200, await changeRtk(store, (await readObject(req)).action))
    throw new HttpError(405, '不支持此请求方法。')
  }
  if (pathname === '/api/manager/dependencies/ego-lite' && method === 'GET') return json(res, 200, await detectEgo())
  if (pathname === '/api/manager/models' && method === 'GET') {
    return json(res, 200, { ...await currentManagerModels(), preferredChoice: store.workspaceChoice(url.searchParams.get('workspacePath') ?? '') })
  }
  if (pathname === '/api/manager/settings/model-choice' && method === 'PUT') {
    const { modelChoice, workspacePath } = await readObject(req)
    const choice = await requestedManagerChoice(modelChoice)
    store.setWorkspaceChoice(workspacePath === scheduleScope ? scheduleScope : resolveWorkspacePath(workspacePath) ?? '', choice)
    return json(res, 200, choice)
  }
  if (pathname === '/api/client-preferences') {
    if (method === 'GET') return json(res, 200, store.clientPreferences)
    if (method === 'POST') {
      const body = await readObject(req)
      if ('importOnly' in body) throw new HttpError(400, '客户端偏好不支持 importOnly 字段。')
      return json(res, 200, store.saveClientPreferences(body.values))
    }
    throw new HttpError(405, '不支持此请求方法。')
  }
  if (pathname === '/api/workspaces/create' && method === 'POST') {
    const { name } = await readObject(req)
    const reserved = [...store.workspaceHistory.history?.paths ?? [], ...store.workspaceHistory.history?.trashedPaths ?? []]
    const workspacePath = createProjectDirectory(homedir(), name as string, reserved, false)
    store.discoverProject(workspacePath)
    store.seedWorkspaceChoice(workspacePath, store.preferredModelChoice)
    const snapshot = store.workspaceHistory
    const history = snapshot.history ?? { current: workspacePath, paths: [] }
    const paths = [...history.paths, workspacePath]
    store.saveWorkspaceHistory(snapshot.revision, { ...history, current: workspacePath, paths })
    return json(res, 201, { workspacePath })
  }
  if (pathname === '/api/workspaces/trash/delete') {
    if (method !== 'POST') throw new HttpError(405, '不支持此请求方法。')
    return json(res, 200, purgeWorkspaceTrash(store, await readObject(req)))
  }
  if (pathname === '/api/workspaces/rename') {
    if (method !== 'POST') throw new HttpError(405, '不支持此请求方法。')
    return json(res, 200, renameWorkspace(store, await readObject(req)))
  }
  if (pathname === '/api/workspaces/history') {
    if (method === 'GET') return json(res, 200, store.workspaceHistory)
    if (method === 'POST') {
      const { revision, history } = await readObject(req)
      return json(res, 200, store.saveWorkspaceHistory(revision, history))
    }
    throw new HttpError(405, '不支持此请求方法。')
  }
  if (pathname === '/api/workspaces/git-media' && (method === 'GET' || method === 'HEAD')) return gitMediaRequest(req, res, url.searchParams)
  if (pathname === '/api/workspaces/git-changes' && method === 'POST') {
    const controller = new AbortController()
    const cancel = () => controller.abort()
    res.once('close', cancel)
    try {
      const body = await readObject(req)
      const choice = body.action === 'message' ? await requestedManagerChoice(body.modelChoice) : undefined
      const snapshot = await gitSnapshot(body, controller.signal, choice)
      if (!res.destroyed) json(res, 200, snapshot)
    } finally { res.off('close', cancel) }
    return
  }
  if (pathname === '/api/workspaces/browse' && method === 'POST') {
    return json(res, 200, await browseWorkspace((await readObject(req)).path))
  }
  if (pathname === '/api/workspaces/entries' && method === 'POST') {
    const { workspacePath, folder } = await readObject(req)
    return json(res, 200, await listWorkspaceEntries(workspacePath, folder))
  }
  if (pathname === '/api/workspaces/reveal' && method === 'POST') {
    await revealWorkspaceEntry(await readObject(req))
    return json(res, 200, { revealed: true })
  }
  if (pathname === '/api/workspaces/entries' && method === 'PUT') {
    return json(res, 200, changeWorkspaceEntry(await readObject(req)))
  }
  if (pathname === '/api/capabilities') {
    if (method === 'GET') return json(res, 200, capabilitySettings())
    if (method === 'PUT') return json(res, 200, updateCapability(await readObject(req)))
    throw new HttpError(405, '不支持此请求方法。')
  }
  if (pathname === '/api/manager/skill-options' && method === 'GET') {
    const workspace = resolveWorkspacePath(url.searchParams.get('workspacePath') ?? undefined)
    return json(res, 200, skillCatalog(await managerSkills(workspace, canOfferImageTool(await readCatalog()))))
  }
  if (pathname === '/api/manager/skills') {
    if (method === 'GET') return json(res, 200, await skillSettings())
    if (method === 'PUT') {
      const { id, enabled } = await readObject(req)
      return json(res, 200, await updateSkillSetting(id, enabled))
    }
    if (method === 'DELETE') {
      const { id, file } = await readObject(req)
      return json(res, 200, await deleteSkill(id, file))
    }
    throw new HttpError(405, '不支持此请求方法。')
  }
  if (pathname === '/api/manager/settings/permissions/grants') {
    if (method === 'GET') {
      const grants = accessGrants().map(({ id, operation, directory, command, background, sandboxPermissions }) => ({
        id, operation, directory, command, background, sandboxPermissions,
      }))
      return json(res, 200, grants)
    }
    if (method === 'DELETE') {
      revokeAccessGrant(stringField((await readObject(req)).id, '授权 ID', 128))
      return json(res, 200, { revoked: true })
    }
    throw new HttpError(405, '不支持此请求方法。')
  }
  if (pathname === '/api/manager/settings/computer-use') {
    if (method === 'GET') return json(res, 200, computerUsePermissions())
    if (method !== 'POST') throw new HttpError(405, '不支持此请求方法。')
    const { target } = await readObject(req)
    if (target !== 'accessibility' && target !== 'screenRecording') throw new HttpError(400, '请选择有效的系统权限。')
    await openComputerUseSettings(target)
    return json(res, 200, { opened: true })
  }
  if (pathname === '/api/manager/settings/chat-cleanup') {
    if (method === 'GET') return json(res, 200, { retentionDays: store.chatCleanupRetentionDays })
    if (method === 'PUT') {
      const { retentionDays } = await readObject(req)
      const saved = store.setChatCleanupRetentionDays(retentionDays)
      manager.refreshChatCleanup()
      return json(res, 200, { retentionDays: saved })
    }
    throw new HttpError(405, '不支持此请求方法。')
  }
  if (pathname === '/api/manager/settings/permissions') {
    if (method === 'PUT') {
      const { mode, windowsHostTerminal } = await readObject(req)
      if (windowsHostTerminal === undefined) store.setPermissionMode(mode)
      else {
        if (process.platform !== 'win32' || typeof windowsHostTerminal !== 'boolean' || mode !== undefined)
          throw new HttpError(400, '请单独提交 Windows 本机 PowerShell 开关。')
        store.setWindowsHostTerminal(windowsHostTerminal)
      }
    } else if (method !== 'GET') throw new HttpError(405, '不支持此请求方法。')
    const settings: ManagerPermissions = {
      mode: store.permissionMode, sandboxUnavailable: store.permissionMode === 'ask' || process.platform === 'win32' ? sandboxUnavailable('settings') : undefined,
      windowsHostTerminal: process.platform === 'win32' ? store.windowsHostTerminal : undefined,
      terminalNetwork: store.permissionMode === 'ask' && process.platform === 'linux' ? 'Linux 终端使用独立网络，无法访问外网或宿主机，后台服务仅在沙箱内监听。' : undefined,
    }
    return json(res, 200, settings)
  }
  if (pathname === '/api' + memorySettingsRoute)
    return memorySettingsRequest(req, res, store.directory)
  if (resource === 'manager' && id === 'chats') {
    if (!action && !rest.length && method === 'GET') return json(res, 200, manager.list())
    if (action && rest.length === 2 && rest[0] === 'context' && method === 'GET') {
      const kind = url.searchParams.get('kind') ?? ''
      const name = url.searchParams.get('name') ?? ''
      const body = manager.contextItemText(action, rest[1], kind, name)
      if (!body) throw new HttpError(404, '这次请求的原文已不可用。')
      return json(res, 200, body)
    }
    if (action && rest[0] === 'terminals') {
      manager.get(action)
      if (rest.length === 1 && method === 'GET') return json(res, 200, terminalJobs(action))
      if (rest.length === 2 && method === 'GET') return json(res, 200, terminalLog(action, rest[1]))
      if (rest.length === 3 && rest[2] === 'stop' && method === 'POST') {
        await readObject(req)
        return json(res, 200, await stopTerminalJob(action, rest[1]))
      }
      throw new HttpError(405, '不支持此请求方法。')
    }
    if (action && !rest.length && method === 'DELETE') {
      manager.deleteChat(action)
      return json(res, 200, { deleted: true })
    }
    if (action && !rest.length && method === 'GET') {
      const cursor = url.searchParams.get('since')
      if (cursor) {
        const disconnected = new AbortController()
        const close = () => disconnected.abort()
        res.once('close', close)
        try { await manager.waitForProgress(action, cursor, disconnected.signal) }
        finally { res.off('close', close) }
        if (res.destroyed) return
      }
      const chat = { ...manager.snapshot(action), progressCursor: manager.progressCursor(action), tokensPerSecond: manager.tokensPerSecond(action) }
      // Project only the oldest live prompt into the browser transcript. It never enters model history or storage.
      const question = fileQuestions(action)[0]
      if (question && chat.activeRequestId === question.requestId) return json(res, 200, { ...chat, messages: [...chat.messages, {
        role: 'assistant', id: 'permission:' + question.id, text: '', createdAt: chat.updatedAt, fileAccess: { chat: action, question },
      }] })
      return json(res, 200, chat)
    }
    if (action && rest.length === 1 && rest[0] === 'read' && method === 'PUT') {
      const { replyId } = await readObject(req)
      return json(res, 200, { read: manager.markRead(action, stringField(replyId, '回复 ID', 128)) })
    }
    if (action && rest.length === 1 && method === 'POST' && (rest[0] === 'pause' || rest[0] === 'resume')) {
      const { runId } = await readObject(req)
      if (runId !== undefined) return json(res, 200, manager.controlWorkflow(action, stringField(runId, '运行 ID', 128), rest[0]))
      return json(res, 200, rest[0] === 'pause' ? manager.pause(action) : manager.resume(action))
    }
    if (action && rest.length === 1 && rest[0] === 'file-access' && method === 'POST') {
      decideFileAccess(action, await readObject(req))
      return json(res, 200, { received: true })
    }
    if (action && rest.length === 1 && rest[0] === 'choice' && method === 'PUT') {
      const { modelChoice } = await readObject(req)
      const choice = await requestedManagerChoice(modelChoice)
      manager.setChoice(action, choice)
      return json(res, 200, choice)
    }
    if (action && rest.length === 2 && rest[0] === 'attachments' && method === 'GET') {
      const ref = manager.get(action).messages.flatMap(message => message.attachments ?? []).find(attachment => attachment.id === rest[1])
      if (!ref) throw new HttpError(404, '附件不存在。')
      const bytes = store.attachment(ref.id)
      res.writeHead(200, { 'Content-Type': ref.type === 'text/plain' ? 'text/plain; charset=utf-8' : ref.type, 'Content-Length': bytes.length, 'Cache-Control': 'private, no-store',
        'Content-Security-Policy': "sandbox; default-src 'none'", 'X-Content-Type-Options': 'nosniff' })
      return res.end(bytes)
    }
    if (action && rest.length === 3 && rest[0] === 'runs' && rest[2] === 'workflow-save' && method === 'PUT') {
      const { save } = await readObject(req)
      manager.decideWorkflowSave(action, rest[1], save)
      return json(res, 200, { received: true })
    }
    if (action && rest.length === 2 && rest[0] === 'messages' && method === 'PUT') {
      const { requestId, text, workflowId, modelChoice } = await readObject(req)
      const edit = () => manager.edit(action, rest[1], stringField(requestId, '消息 ID', 128), stringField(text, '消息', 65536),
        workflowId == null ? workflowId : stringField(workflowId, '工作流 ID', 128))
      const choice = modelChoice ? await requestedManagerChoice(modelChoice) : undefined
      const chat = choice ? managerTurnChoice.run(choice, edit) : edit()
      return json(res, chat.status === 'pending' ? 202 : 200, chat)
    }
    if (action && rest.length === 1 && rest[0] === 'messages' && method === 'POST') {
      const { requestId, text, workspacePath, workflowId, minimalMode, modelChoice, attachments, requireExisting, gitTurn, gitRepository } = await readObject(req, Infinity)
      const send = () => manager.send(
        action,
        stringField(requestId, '消息 ID', 128),
        stringField(text, '消息', 65536, true),
        workspacePath,
        workflowId === undefined ? undefined : stringField(workflowId, '工作流 ID', 128),
        minimalMode, false, attachments, requireExisting === true, gitTurn === true,
        gitRepository === undefined ? undefined : stringField(gitRepository, '提交仓库', 4096),
      )
      const choice = modelChoice ? await requestedManagerChoice(modelChoice) : undefined
      const sendWithChoice = () => choice ? managerTurnChoice.run(choice, send) : send()
      if (action === egoInstallChat && text === egoInstallRequest) {
        const previous = store.chat(action)
        if (previous?.status === 'pending') return json(res, 202, previous)
        return json(res, 202, installingEgo.run(true, sendWithChoice))
      }
      const chat = sendWithChoice()
      return json(res, chat.status === 'pending' ? 202 : 200, chat)
    }
    if (action && rest.length === 1 && rest[0] === 'workspace' && method === 'PUT') {
      const { workspacePath } = await readObject(req)
      if (workspacePath === undefined) throw new HttpError(400, '请选择工作区。')
      return json(res, 200, manager.setWorkspace(action, workspacePath))
    }
  }
  if (rest.length) throw new HttpError(404, '接口不存在。')
  if (resource === 'workflows') {
    if (!id && !action && method === 'GET') {
      const scope = url.searchParams.get('workspacePath')
      if (scope === null) return json(res, 200, store.workflows())
      const workspace = resolveWorkspacePath(scope)
      if (workspace) store.discoverProject(workspace)
      return json(res, 200, store.workflows(workspace ?? ''))
    }
    if (!id && !action && method === 'POST') {
      const body = await readObject(req)
      const project = resolveWorkspacePath(body.projectPath)
      const workflow = parseWorkflow({ ...body, workspacePath: undefined })
      return json(res, 201, store.create(await assignSubagentAliases(workflow), project))
    }
    if (id && !action && method === 'GET') return json(res, 200, store.workflow(id))
    if (id && !action && method === 'PUT') {
      const body = await readObject(req)
      if (body.id !== id) throw new HttpError(400, '工作流 ID 与 URL 不一致。')
      const existing = store.workflow(id)
      // The editor echoes the whole definition, including the saved run directory.
      const sameDirectory = body.workspacePath === existing.workspacePath
      const workflow = parseWorkflow(sameDirectory ? { ...body, workspacePath: undefined } : body)
      return json(res, 200, store.update(await assignSubagentAliases(workflow, existing)))
    }
    if (id && !action && method === 'DELETE') {
      store.delete(id)
      return json(res, 200, { deleted: true })
    }
    if (id && action === 'runs' && method === 'POST') {
      const body = await readObject(req)
      const input = stringField(body.input ?? '', '运行输入', 65536, true)
      if (body.workspacePath !== undefined && typeof body.workspacePath !== 'string') throw new HttpError(400, '工作区路径无效。')
      const workflow = store.workflow(id)
      return json(res, 202, runner.start(workflow, input, undefined, undefined, undefined, body.workspacePath))
    }
  }
  if (resource === 'runs') {
    if (!id && !action && method === 'GET') return json(res, 200, runner.snapshots())
    if (id && !action && method === 'GET') return json(res, 200, runner.snapshot(id))
    if (id && action === 'events' && method === 'GET') return streamRun(res, runner, id)
    if (id && action === 'file-access' && method === 'POST') {
      decideFileAccess('run:' + id, await readObject(req))
      return json(res, 200, { received: true })
    }
    if (id && action === 'answer' && method === 'POST') {
      const { questionId, answer } = await readObject(req)
      return json(res, 200, runner.answer(id, stringField(questionId, '问题 ID', 128), stringField(answer, '回答', 65536)))
    }
    if (id && action === 'cancel' && method === 'POST') return json(res, 200, runner.cancel(id))
  }
  if (resource === 'providers' && isSource(id) && action === 'enabled-models' && !rest.length && method === 'PUT') {
    const { models, imageInputOverrides } = await readObject(req)
    await setEnabledModels(id, models, imageInputOverrides)
    return json(res, 200, await discoverAgents())
  }
  if (resource === 'providers' && isSource(id) && action === 'models' && !rest.length && method === 'POST') {
    await refreshProviderModels(id)
    return json(res, 200, await discoverAgents())
  }
  if (resource === 'providers' && isSource(id) && action === 'key' && !rest.length && method === 'GET') {
    const config = await readPiConfig(id)
    if (!config || !('key' in config)) throw new HttpError(404, '供应商没有可读取的 API Key。')
    return json(res, 200, { source: id, key: config.key })
  }
  if (pathname === '/api/providers/models' && method === 'POST')
    return json(res, 200, await fetchProviderModels(await readObject(req)))
  if (pathname === '/api/providers/image-route/auto' && method === 'GET')
    return json(res, 200, { route: await automaticImageRoute(await readCatalog()) })
  if (resource === 'providers' && id === 'image-route' && !action && method === 'PUT') {
    await setImageRoute(await readObject(req))
    return json(res, 200, await discoverAgents())
  }
  if (resource === 'providers' && !action) {
    if (!id && method === 'POST') {
      await saveCustomProvider(await readObject(req))
      return json(res, 201, await discoverAgents())
    }
    if (isCustomSource(id) && method === 'PUT') {
      await saveCustomProvider(await readObject(req), id)
      return json(res, 200, await discoverAgents())
    }
    if (isSource(id) && method === 'DELETE') {
      await removeProvider(id)
      return json(res, 200, await discoverAgents())
    }
  }
  if (resource === 'agents') {
    if (!id && !action && method === 'GET') return json(res, 200, { ...await discoverAgents(), startupImport })
    if (id === 'pi' && (!action || action === 'default') && method === 'POST') {
      const { sourceId } = await readObject(req)
      if (!isSource(sourceId)) throw new HttpError(400, '请选择有效的配置来源。')
      try {
        if (action === 'default') {
          await setDefaultSource(sourceId)
          return json(res, 200, await discoverAgents())
        }
        return json(res, 200, await configurePi(sourceId))
      }
      catch (error) { throw new HttpError(400, error instanceof Error ? error.message : 'Pi 初始化失败，请检查配置来源。') }
    }
  }
  throw new HttpError(404, '接口不存在。')
}

const runtime = new SharedRuntime(dataDirectory(), openRuntime, async (req, res) => {
  const url = validateRequest(req)
  if (await a2a.handle(req, res, url)) return
  if (url.pathname === '/manager-preview.png') return managerPreview(req, res, id => manager.get(id))
  if (url.pathname === '/file-preview.json') {
    const { filePreviewRequest } = await import('./file-preview')
    return filePreviewRequest(req, res, id => manager.workspaceFor(manager.get(id)))
  }
  if (url.pathname === '/workspace-agents.json')
    return serveDist(url.pathname, req, res, dist)
  return api(req, res, url)
})

const server = createServer(async (req, res) => {
  try {
    if (desktopToken) {
      if (req.headers['x-alpha-desktop'] !== desktopToken) throw new HttpError(403, 'Desktop access required.')
      delete req.headers['x-alpha-desktop']
    }
    const url = validateRequest(req)
    const { pathname } = url
    if (pathname.startsWith('/api/') || pathname === '/.well-known/agent-card.json'
      || pathname === '/manager-preview.png' || pathname === '/file-preview.json' || pathname === '/workspace-agents.json')
      return await runtime.dispatch(req, res)
    if (vite) return vite.middlewares(req, res, () => json(res, 404, { error: '文件不存在。' }))
    await serveDist(pathname, req, res, dist)
  } catch (error) {
    if (res.headersSent || res.destroyed) return
    const message = error instanceof HttpError ? error.message : '本机服务出错，请检查服务状态。'
    json(res, error instanceof HttpError ? error.status : 500, { error: message })
  }
})

if (!production) {
  const { createServer: createViteServer } = await import('vite')
  vite = await createViteServer({ root: projectRoot, server: { port, strictPort: true, middlewareMode: true, hmr: { server, clientPort: port } } })
}
server.on('error', async (error: NodeJS.ErrnoException) => {
  if (desktop && process.connected && error.code === 'EADDRINUSE') process.send?.('port-in-use')
  console.error(error.code === 'EADDRINUSE' ? `端口 ${port} 已被占用。${production ? '请通过 PORT 指定可用端口。' : '请释放调试端口后重试。'}` : '本机服务启动失败。')
  await vite?.close()
  process.exit(1)
})
server.listen(port, '127.0.0.1', async () => {
  try {
    if (!production && ['darwin', 'win32'].includes(process.platform)) {
      void prepareDesktopOverlay()
    }
    await runtime.prepare()
    console.log(`Alpha   http://127.0.0.1:${port}`)
    if (continueChatId) {
      void Promise.resolve().then(() => manager.continueAfterRestart(continueChatId))
        .then(() => console.log(`已继续聊天 ${continueChatId}。`))
        .catch(error => console.error(`无法继续聊天 ${continueChatId}：`, error))
    }
    if (desktop && process.connected) process.send?.({ type: 'ready', desktopToken })
  } catch (error) {
    if (!closing) { console.error(error); process.exit(1) }
  }
})

let closing = false
async function shutdown() {
  if (closing) return
  closing = true
  server.close()
  await runtime.close(async () => {
    stopScheduler()
    const managerStopped = manager.shutdown()
    runner.cancelAll()
    await Promise.all([managerStopped, shutdownTerminals(), shutdownMcp()])
    store.close()
  })
  await vite?.close()
  process.exit(0)
}
process.once('SIGINT', shutdown)
process.once('SIGTERM', shutdown)
if (desktop) {
  process.once('disconnect', shutdown)
  if (!process.connected) void shutdown()
}
