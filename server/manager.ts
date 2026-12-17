import { resolveScriptReferences } from './schedule-scripts'
import { checkScheduleRevision } from './scheduler'
import { chatScope, nextOccurrence, scheduleChatPrefix, type ScheduledTask } from '../shared/schedule'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { rmdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { workspaceAgentName, workspaceKey } from '../shared/workspace'
import { createProjectDirectory, projectHandoffContext } from './project-initialization'
import { alphaControlTool } from './alpha-control'
import { commitEnabled, commitKey, displayLanguage, displayLanguageKey, replyLanguage, replyLanguageKey } from '../shared/alpha-settings'
import { join } from 'node:path'
import { resolveGitSubmodule } from './git-changes'
import { setTimeout as wait } from 'node:timers/promises'
import type { ManagerChat, ManagerMessage, ManagerSummary } from '../shared/manager'
import { updateContext } from '../shared/context-window'
import type { ManagerChoice } from '../shared/manager-models'
import { transientPhases, type Workflow } from '../shared/types'
import type { StartSubagent } from './subagents'
import { appendManagerActivity, appendText, interruptSubagents } from './agent-progress'
import { discoverAgents, executeManagerTask } from './agents'
import { attachmentBlocks, recentAttachments, saveAttachments } from './chat-attachments'
import { EgoBrowserRun } from './ego-browser'
import { terminalJobs } from './terminal-jobs'
import { withFileAccess } from './file-access'
import { contextRequestText } from './context-window'
import { HttpError } from './http'
import { replyQuestion } from './clarification'
import { projectAgentTool } from './project-agent-tool'
import { Inbox, liveManager, updateLiveChoice, type LiveManager } from './live-agent'
import { normalModelHistory, subagentHistory } from './model-history'
import { managerTurnChoice } from './manager-models'
import { planTurn, prepareNormalTurn, type ManagerExecution } from './manager-planner'
import { resolveWorkspacePath } from './paths'
import { Runner } from './runner'
import { Store } from './store'
import { stringField } from './workflow'

interface PendingTurn extends LiveManager {
  requestId: string
  controller: AbortController
  revision: number
  changed: AbortController
  queued: ManagerMessage[]
  steer?: (message: ManagerMessage) => void
  checkpoint?: () => void
}

function putReply(messages: ManagerMessage[], afterId: string, reply: ManagerMessage) {
  const index = messages.findIndex(item => item.id === reply.id)
  if (index >= 0) messages[index] = reply
  else messages.splice(messages.findIndex(item => item.id === afterId) + 1, 0, reply)
}

function checkId(id: string) {
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(id)) {
    throw new HttpError(400, '会话或消息 ID 无效。')
  }
}

export class Manager {
  private readonly active = new Map<string, PendingTurn>()
  private readonly browserRuns = new Set<EgoBrowserRun>()
  private closed = false

  constructor(
    private readonly store: Store,
    private readonly runner: Runner,
    private readonly planner: typeof planTurn = planTurn,
    private readonly discover: typeof discoverAgents = () => discoverAgents(false),
    private readonly executeDirect: typeof executeManagerTask = executeManagerTask,
    private readonly projectRoot = homedir(),
  ) {}

  list(): ManagerSummary[] { return this.store.chatSummaries() }

  deleteChat(id: string) {
    this.store.transaction(() => {
      const chat = this.get(id)
      if (chat.status === 'pending' || this.active.has(id)) throw new HttpError(409, '请先暂停当前对话，再删除。')
      if (terminalJobs(id).some(job => job.state === 'running')) throw new HttpError(409, '请先停止此对话的后台终端，再删除。')
      this.store.deleteChat(id)
    })
  }

  markRead(id: string, replyId: string) {
    checkId(id)
    return this.store.markChatRead(id, replyId)
  }

  contextItemText(chatId: string, request: string, kind: string, name: string) {
    const chat = this.get(chatId)
    const cached = contextRequestText(chatId, request)
    if (cached && chat.messages.some(message => message.id === cached.replyId))
      return cached.items.get(kind + '/' + name)
    const direct = this.store.contextItemText(chatId, request, kind, name)
    if (direct) return direct
    for (const message of chat.messages) {
      if (!message.runId) continue
      const scope = 'run:' + message.runId
      const recent = contextRequestText(scope, request)
      if (recent) return recent.items.get(kind + '/' + name)
      const detail = this.store.contextItemText(scope, request, kind, name)
      if (detail) return detail
    }
  }

  get(id: string): ManagerChat {
    checkId(id)
    const chat = this.store.chat(id)
    if (!chat) throw new HttpError(404, '会话不存在。')
    return chat
  }

  workspaceFor(chat: ManagerChat, workflowWorkspace?: string): string {
    return chat.workspacePath ?? workflowWorkspace ??
      join(this.store.directory, 'manager-workspaces', createHash('sha256').update(chat.id).digest('hex'))
  }

  decideWorkflowSave(id: string, runId: string, save: unknown): ManagerChat {
    if (typeof save !== 'boolean') throw new HttpError(400, '请选择是否保存工作流。')
    return this.store.transaction(() => {
      const chat = this.get(id)
      const message = chat.messages.find(item => item.role === 'assistant' && item.runId === runId)
      if (!message?.workflowSave) throw new HttpError(404, '对话中找不到这个临时工作流。')
      const decision = save ? 'saved' : 'dismissed'
      if (message.workflowSave === decision) return chat
      if (message.workflowSave !== 'pending') throw new HttpError(409, '已处理这个工作流。')
      if (!message.workflowResult && !this.store.run(runId).finishedAt) throw new HttpError(409, '请等待工作流执行结束。')
      if (save) {
        const workflow = message.workflowDraft ?? this.store.runWorkflow(runId)
        this.store.create(workflow, workflow.workspacePath)
      }
      delete message.workflowDraft
      message.workflowSave = decision
      chat.updatedAt = new Date().toISOString()
      this.store.updateChatTranscript(chat)
      return chat
    })
  }

  progressCursor(id: string) {
    const turn = this.active.get(id)
    return turn && `${turn.requestId}:${turn.revision}`
  }

  // Keep the existing snapshot/approval poll. Wake it as soon as progress is
  // saved, including a helper start. The cursor covers updates between polls.
  async waitForProgress(id: string, cursor: string, disconnected: AbortSignal) {
    const turn = this.active.get(id)
    if (!turn || cursor !== this.progressCursor(id)) return
    const signal = AbortSignal.any([turn.changed.signal, turn.controller.signal, disconnected])
    await wait(850, undefined, { signal }).catch(error => { if (!signal.aborted) throw error })
  }

  pause(id: string): ManagerChat {
    return this.store.transaction(() => {
      let chat = this.get(id)
      if (chat.status === 'paused') return chat
      const turn = chat.status === 'pending' ? this.active.get(id) : undefined
      if (chat.status === 'pending' && turn?.requestId !== chat.activeRequestId) throw new HttpError(409, '请在执行本轮任务的服务中暂停。')
      const runIds = [...new Set(chat.messages.flatMap(message => message.runId && this.store.hasRun(message.runId) ? [message.runId] : []))]
        .filter(runId => this.runner.pause(runId))
      if (!turn && !runIds.length) return chat
      if (turn) {
        turn.checkpoint?.()
        turn.controller.abort()
        this.active.delete(id)
        chat = this.get(id)
      }
      const alreadyPaused = chat.paused?.runIds ?? []
      chat.paused = { manager: !!turn, choice: turn?.choice, runIds: [...alreadyPaused, ...runIds],
        ...(alreadyPaused.length && { alreadyPaused }) }
      chat.status = 'paused'
      delete chat.activeAssistantId
      delete chat.activeRequestId
      chat.updatedAt = new Date().toISOString()
      this.store.saveChat(chat)
      return chat
    })
  }

  resume(id: string): ManagerChat {
    const chat = this.store.transaction(() => {
      const current = this.get(id)
      if (!current.paused || current.status === 'pending' || current.status === 'ready') return current
      if (!current.paused.manager) {
        const held = current.paused.alreadyPaused ?? []
        for (const runId of current.paused.runIds) if (!held.includes(runId)) this.runner.resume(runId)
        if (held.length) current.paused = { manager: false, runIds: held }
        else delete current.paused
        current.status = 'ready'
        current.updatedAt = new Date().toISOString()
        this.store.saveChat(current)
      }
      return current
    })
    if (chat.status === 'pending' || !chat.paused?.manager) return chat
    const user = chat.messages.findLast(message => message.role === 'user')!
    const resume = () => this.send(id, randomUUID(), '继续', chat.workspacePath, user.workflowId, !!user.minimalMode, true, undefined, false, !!user.gitRepository, user.gitRepository)
    const choice = chat.modelChoice ?? chat.paused.choice
    return choice ? managerTurnChoice.run(choice, resume) : resume()
  }

  continueAfterRestart(id: string): ManagerChat {
    const chat = this.get(id)
    if ((chat.status === 'ready' || chat.status === 'pending') && !chat.paused) return chat
    const user = chat.messages.findLast(message => message.role === 'user')
    if (!user) return chat
    const continueTask = () => this.send(id, randomUUID(), '继续', chat.workspacePath, user.workflowId,
      !!user.minimalMode, !!chat.paused, undefined, true, !!user.gitRepository, user.gitRepository)
    const choice = chat.modelChoice ?? chat.paused?.choice
    return choice ? managerTurnChoice.run(choice, continueTask) : continueTask()
  }

  controlWorkflow(id: string, runId: string, action: 'pause' | 'resume'): ManagerChat {
    return this.store.transaction(() => {
      const chat = this.get(id)
      if (!chat.messages.some(message => message.runId === runId)) throw new HttpError(404, '当前对话没有这次运行。')
      if (chat.status === 'pending' || chat.paused?.manager) throw new HttpError(409, '当前 Agent 的状态已变化，请刷新后重试。')
      const held = new Set(chat.paused?.runIds)
      if (action === 'pause') {
        if (!this.runner.pause(runId)) return chat
        held.add(runId)
      } else {
        if (!held.delete(runId)) return chat
        this.runner.resume(runId)
      }
      chat.paused = held.size ? { manager: false, runIds: [...held] } : undefined
      chat.status = 'ready'
      chat.updatedAt = new Date().toISOString()
      this.store.saveChat(chat)
      return chat
    })
  }

  setChoice(id: string, choice: ManagerChoice) {
    this.store.transaction(() => {
      const chat = this.get(id)
      const turn = this.active.get(id)
      if (chat.status === 'pending' && turn?.requestId !== chat.activeRequestId)
        throw new HttpError(409, '请在执行本轮任务的服务中切换模型。')
      chat.modelChoice = choice
      chat.updatedAt = new Date().toISOString()
      this.store.saveChat(chat)
      this.store.setWorkspaceChoice(chatScope(chat), choice)
      if (turn) updateLiveChoice(turn, choice)
    })
  }

  setWorkspace(id: string, value: unknown): ManagerChat {
    return this.store.transaction(() => {
      const chat = this.get(id)
      if (chat.status === 'pending' || chat.paused) throw new HttpError(409, '当前 Agent 正在处理消息，请在本轮结束后切换工作区。')
      const path = resolveWorkspacePath(value)
      if (path) this.store.discoverProject(path)
      if (path === chat.workspacePath) return chat
      if (path) chat.workspacePath = path
      else delete chat.workspacePath
      chat.updatedAt = new Date().toISOString()
      this.store.saveChat(chat)
      return chat
    })
  }

  send(id: string, requestId: string, text: string, workspacePath?: unknown, workflowId?: string, minimalMode: unknown = false, continuing = false, attachmentInput?: unknown, requireExisting = false, gitTurn = false, gitRepository?: string): ManagerChat {
    checkId(id)
    checkId(requestId)
    text = stringField(text, '消息', 65536, true).trim()
    if (typeof minimalMode !== 'boolean') throw new HttpError(400, '普通模式需要布尔值。')
    if (minimalMode && workflowId !== undefined) throw new HttpError(400, '普通模式与指定工作流不能同时选择。')
    if (this.closed) throw new HttpError(503, '本机服务正在关闭。')
    const active = this.active.get(id)
    const result = this.store.transaction(() => {
      const previous = this.store.chat(id)
      if (requireExisting && !previous) throw new HttpError(404, '会话已删除。')
      const attachments = saveAttachments(attachmentInput, this.store, previous?.messages ?? [])
      if (!text) {
        if (!attachments) throw new HttpError(400, '请输入消息或添加附件。')
        text = '请查看附件。'
      }
      const duplicate = previous?.messages.find(message => message.role === 'user' && message.id === requestId)
      if (previous && duplicate) {
        if (duplicate.text !== text || duplicate.gitRepository !== gitRepository || JSON.stringify(duplicate.attachments) !== JSON.stringify(attachments)) throw new HttpError(409, '此消息 ID 已用于另一条消息。')
        if (duplicate.workflowId !== workflowId || (duplicate.minimalMode ?? false) !== minimalMode) {
          throw new HttpError(409, '此消息 ID 已用于另一种工作流选择。')
        }
        if (workspacePath !== undefined && workspacePath !== (duplicate.workspacePath ?? '') && resolveWorkspacePath(workspacePath) !== duplicate.workspacePath) {
          throw new HttpError(409, '此消息 ID 已用于另一个工作区。')
        }
        return { chat: previous }
      }
      if (continuing && previous && !previous.paused) return { chat: previous }
      const pending = previous?.status === 'pending'
      if (gitTurn && (pending || (previous?.paused && !continuing))) throw new HttpError(409, '请在当前轮次结束后提交。')
      if (pending && (!active || active.requestId !== previous.activeRequestId)) {
        throw new HttpError(409, '另一服务正在处理上一条消息。')
      }
      const path = resolveWorkspacePath(workspacePath === undefined ? previous?.workspacePath : workspacePath)
      if (gitRepository !== undefined && (!gitTurn || !path || !gitRepository)) throw new HttpError(400, '提交仓库无效。')
      if (gitTurn && previous && path !== previous.workspacePath) throw new HttpError(409, '会话工作区已变化，请刷新后提交。')
      if ((pending || previous?.paused) && path !== previous.workspacePath) throw new HttpError(409, '请在本轮结束后切换工作区。')
      if (path) this.store.discoverProject(path)
      const selected = workflowId === undefined ? undefined : this.store.workflow(workflowId, path ?? '')
      const workspace = path ? { workspacePath: path } : {}
      const now = new Date().toISOString()
      const choice = (gitTurn ? previous?.modelChoice : undefined) ?? managerTurnChoice.getStore() ?? previous?.modelChoice ?? this.store.workspaceChoice(chatScope({ id, workspacePath: path }))
      const turnChoice = gitTurn && choice ? { ...choice, reasoningEffort: 'low' as const } : choice
      const message: ManagerMessage = {
        id: requestId, role: 'user', text, createdAt: now, ...(attachments && { attachments }),
        ...(turnChoice && { modelChoice: turnChoice }), ...(gitRepository && { gitRepository }),
        ...(selected && { workflowId }), ...(minimalMode && { minimalMode }), ...workspace,
      }
      const pausedReview = previous?.paused?.manager && previous.reviewRequestId
        ? previous.messages.find(item => item.id === previous.reviewRequestId) : undefined
      const resumesReview = pausedReview && pausedReview.workflowId === workflowId
        && !!pausedReview.minimalMode === minimalMode && pausedReview.gitRepository === gitRepository
      const chat: ManagerChat = {
        ...(previous?.projectOrigin && { projectOrigin: previous.projectOrigin }),
        id, ...workspace, title: previous?.title ?? [...text.replace(/\s+/g, ' ')].slice(0, 36).join(''),
        ...(choice && { modelChoice: choice }), updatedAt: now, status: 'pending', activeRequestId: pending ? active!.requestId : requestId,
        ...((pending || resumesReview) && { reviewRequestId: previous?.reviewRequestId }),
        ...(pending && previous.activeAssistantId && { activeAssistantId: previous.activeAssistantId }),
        ...(previous?.latestReplyId && { latestReplyId: previous.latestReplyId }),
        ...(previous?.memory && { memory: previous.memory }),
        messages: [...(previous?.messages ?? []), message],
      }
      const pausedRuns = previous?.paused?.runIds ?? []
      const held = continuing ? previous?.paused?.alreadyPaused ?? [] : selected ? pausedRuns : []
      if (held.length) chat.paused = { manager: false, runIds: held }
      for (const runId of pausedRuns) if (!held.includes(runId)) this.runner.resume(runId)
      this.store.saveChat(chat)
      return { chat, message, selected, pending }
    })
    if (!result.message) return result.chat
    if (active && result.pending) {
      const choice = result.message.modelChoice
      if (choice) updateLiveChoice(active, choice)
      // Revoke before the inbox receipt: a desktop approval or batch may still be in flight.
      active.desktopRequest = undefined
      active.queued.push(result.message)
      active.steer?.(result.message)
    } else if (result.message.modelChoice) managerTurnChoice.run(result.message.modelChoice, () => this.startTurn(result.chat, result.selected))
    else this.startTurn(result.chat, result.selected)
    return result.chat
  }

  private createChat(parentId: string, messageId: string, turn: PendingTurn, toolCallId: string) {
    turn.controller.signal.throwIfAborted()
    if (this.closed || this.active.get(parentId) !== turn) throw new HttpError(409, '当前会话已停止。')
    turn.checkpoint?.()
    const parent = this.get(parentId)
    const users = parent.messages.filter(item => item.role === 'user')
    const source = users.at(-1)
    if (!source || source.id !== messageId || users.length < 2) throw new HttpError(409, '仅可将已有对话中的最新需求转交新会话。')
    if (source.forwardedChatId) return { chatId: source.forwardedChatId, taskStarted: true }
    const id = (parentId.startsWith(scheduleChatPrefix) ? scheduleChatPrefix : 'chat-') + randomUUID()
    const now = new Date().toISOString()
    const choice = turn.choice ?? parent.modelChoice
    const child: ManagerChat = {
      id, title: [...source.text.replace(/\s+/g, ' ')].slice(0, 36).join(''),
      workspacePath: parent.workspacePath, modelChoice: choice,
      status: 'pending', activeRequestId: 'initial', updatedAt: now,
      messages: [{ id: 'initial', role: 'user', text: source.text, createdAt: now,
        workspacePath: parent.workspacePath, modelChoice: choice, minimalMode: source.minimalMode,
        attachments: source.attachments }],
    }
    // Persist both sides before stopping the original execution or starting the new one.
    this.store.transaction(() => {
      source.forwardedChatId = id
      const reply = parent.messages.find(item => item.id === parent.activeAssistantId)
      const text = displayLanguage(this.store.clientPreferences[displayLanguageKey]) === 'en'
        ? 'Continued in a new chat.' : '已转到新会话处理。'
      if (reply) {
        reply.text = text
        delete reply.liveText
        reply.deliveredAt = now
        parent.latestReplyId = reply.id
      } else {
        const receipt = { id: randomUUID(), role: 'assistant' as const, text, createdAt: now, deliveredAt: now }
        parent.messages.push(receipt)
        parent.latestReplyId = receipt.id
      }
      for (const item of parent.messages) {
        interruptSubagents(item, text)
        for (const progress of [item, ...(item.subagents ?? [])]) {
          for (const entry of progress.activities ?? []) {
            const tool = entry.tool
            if (tool?.state !== 'running') continue
            const transferred = tool.name === 'alpha_control' && tool.id.endsWith(':' + toolCallId)
            tool.state = transferred ? 'succeeded' : 'cancelled'
            tool.resultSummary = text
          }
        }
      }
      parent.status = parent.paused ? 'paused' : 'ready'
      parent.updatedAt = now
      delete parent.activeRequestId
      delete parent.activeAssistantId
      this.store.saveChat(child)
      this.store.saveChat(parent)
    })
    this.active.delete(parentId)
    turn.controller.abort()
    if (choice) managerTurnChoice.run(choice, () => this.startTurn(child))
    else this.startTurn(child)
    return { chatId: id, taskStarted: true }
  }

  private initializeProject(parentId: string, messageId: string, name: string, task: string | undefined, turn: PendingTurn) {
    turn.controller.signal.throwIfAborted()
    if (this.closed || this.active.get(parentId) !== turn) throw new HttpError(409, '当前会话已停止。')
    const parent = this.get(parentId)
    const id = 'project-' + createHash('sha256').update(JSON.stringify([parentId, messageId])).digest('hex')
    const existing = this.store.chat(id)
    if (existing) return { name: workspaceAgentName(existing.workspacePath), workspacePath: existing.workspacePath!, chatId: id, taskStarted: existing.messages[0]?.id === 'initial' }
    const listed = this.store.workspaceHistory.history
    const workspacePath = createProjectDirectory(this.projectRoot, name, [...listed?.paths ?? [], ...listed?.trashedPaths ?? []])
    const now = new Date().toISOString()
    const choice = this.store.preferredModelChoice ?? turn.choice ?? parent.modelChoice
    const child: ManagerChat = {
      id, title: workspaceAgentName(workspacePath), workspacePath, projectOrigin: { chatId: parentId, messageId },
      status: 'ready', updatedAt: now, ...(choice && { modelChoice: choice }), messages: [],
    }
    if (task) {
      const input = '项目目录和工作区已初始化，你就是该项目的 Agent。请在当前工作目录完成以下任务，不要为本次交接重复创建项目。\n\n' + task +
        '\n\n以下是发起 Agent 与用户的前期讨论，供理解项目需求；以以上交接任务和用户最新要求为准：\n' + JSON.stringify(projectHandoffContext(parent))
      child.status = 'pending'
      child.activeRequestId = 'initial'
      child.messages.push({ id: 'initial', role: 'user', text: input, createdAt: now, workspacePath, minimalMode: true,
        ...(choice && { modelChoice: choice }), attachments: recentAttachments(parent.messages) })
    }
    try {
      this.store.transaction(() => {
        this.store.discoverProject(workspacePath)
        this.store.seedWorkspaceChoice(workspacePath, choice)
        this.store.saveChat(child)
        const { revision, history } = this.store.workspaceHistory
        const state = history ?? { current: '', paths: [] }
        const key = workspaceKey(workspacePath)
        if (![...state.paths, ...(state.trashedPaths ?? [])].some(path => workspaceKey(path) === key)) {
          this.store.saveWorkspaceHistory(revision, { ...state, paths: [...state.paths, workspacePath] })
        }
      })
    } catch (error) {
      // Only remove our still-empty directory if registration failed.
      try { rmdirSync(workspacePath) } catch { /* Never remove project contents. */ }
      throw error
    }
    if (task && choice) managerTurnChoice.run(choice, () => this.startTurn(child))
    else if (task) this.startTurn(child)
    return { name: workspaceAgentName(workspacePath), workspacePath, chatId: id, taskStarted: !!task }
  }

  private saveScheduledChat(task: ScheduledTask, id: string, now: number) {
    const missing = task.scripts?.find(script => !script.content.trim())
    if (missing) throw new HttpError(409, `任务脚本缺失或为空：${missing.name}`)
    const prompt = resolveScriptReferences(task.prompt, this.store.scheduleDirectory(task.id), task.scripts ?? [])
    const createdAt = new Date(now).toISOString()
    const { modelChoice } = task
    const workspacePath = task.workspacePath || undefined
    const chat: ManagerChat = { id, title: task.name, updatedAt: createdAt, status: 'pending', activeRequestId: 'initial',
      workspacePath, modelChoice, messages: [{ id: 'initial', role: 'user', text: prompt,
        workspacePath, createdAt, minimalMode: true, modelChoice }] }
    this.store.saveChat(chat)
    return chat
  }

  startScheduled(taskId: string, now: number) {
    const claim = this.store.transaction(() => {
      const task = this.store.schedule(taskId)
      if (!task?.enabled || task.nextRun == null || task.nextRun > now) return
      const id = scheduleChatPrefix + createHash('sha256').update(JSON.stringify(['slot', taskId, task.nextRun])).digest('hex')
      const chat = this.store.chat(id) ? undefined : this.saveScheduledChat(task, id, now)
      return { slot: task.nextRun, chat }
    })
    if (!claim) return
    const { chat } = claim
    if (chat) managerTurnChoice.run(chat.modelChoice!, () => this.startTurn(chat))
    // Commit the conversation first. A retry after interruption can advance the same slot without launching twice.
    this.store.transaction(() => {
      const task = this.store.schedule(taskId)
      if (task?.enabled && task.nextRun === claim.slot) this.store.saveSchedule({ ...task, nextRun: nextOccurrence(task.timing, now) })
    })
  }

  runScheduleNow(taskId: string, revision: unknown, requestId: unknown) {
    if (typeof requestId !== 'string') throw new HttpError(400, '请提供运行请求 ID。')
    checkId(requestId)
    const id = scheduleChatPrefix + createHash('sha256').update(JSON.stringify([taskId, requestId])).digest('hex')
    const { chat, created } = this.store.transaction(() => {
      const existing = this.store.chat(id)
      if (existing) return { chat: existing, created: false }
      if (this.closed) throw new HttpError(503, '本机服务正在关闭。')
      const task = checkScheduleRevision(this.store, taskId, revision)
      return { chat: this.saveScheduledChat(task, id, Date.now()), created: true }
    })
    if (created) managerTurnChoice.run(chat.modelChoice!, () => this.startTurn(chat))
    return { chat, created }
  }

  private startTurn(chat: ManagerChat, selected?: Workflow) {
    const { id } = chat
    const turn: PendingTurn = { chatId: id, requestId: chat.activeRequestId!, controller: new AbortController(), revision: 0, changed: new AbortController(), queued: [], choice: managerTurnChoice.getStore() ?? chat.modelChoice }
    this.active.set(id, turn)
    const respond = () => liveManager.run(turn, () => this.respond(chat, turn, selected))
    void (turn.choice ? managerTurnChoice.run(turn.choice, respond) : respond()).catch(error => {
      if (!turn.controller.signal.aborted) {
        this.fail(id, turn, error instanceof HttpError ? error.message : '当前 Agent 未能完成本轮任务，请检查工作区和供应商配置后重试。')
      }
    }).catch(() => console.error('alpha 会话写入失败，请检查本机数据目录。')).finally(() => {
      if (this.active.get(id) === turn) this.active.delete(id)
    })
  }

  edit(id: string, originalId: string, requestId: string, text: string, workflowId?: string | null): ManagerChat {
    checkId(originalId)
    checkId(requestId)
    text = stringField(text, '消息', 65536).trim()
    if (!text) throw new HttpError(400, '请输入消息。')
    if (this.closed) throw new HttpError(503, '本机服务正在关闭。')
    const active = this.active.get(id)
    const result = this.store.transaction(() => {
      const chat = this.get(id)
      const duplicate = chat.messages.find(item => item.id === requestId)
      if (duplicate) {
        if (duplicate.editedFrom !== originalId || duplicate.text !== text) throw new HttpError(409, '此消息 ID 已用于另一条消息。')
        if (workflowId !== undefined && (duplicate.workflowId !== (workflowId ?? undefined) || !!duplicate.minimalMode !== (workflowId === null))) {
          throw new HttpError(409, '此消息 ID 已用于另一种工作流选择。')
        }
        return { chat }
      }
      const index = chat.messages.findIndex(item => item.id === originalId && item.role === 'user')
      if (index < 0) throw new HttpError(409, '原消息已更改，请刷新对话。')
      if (chat.status === 'pending' && (!active || active.requestId !== chat.activeRequestId)) throw new HttpError(409, '另一服务正在处理上一条消息。')
      const original = chat.messages[index]
      // An omitted choice keeps the original mode; null explicitly returns to normal chat.
      const selectedId = workflowId === undefined ? original.workflowId : workflowId
      const selected = selectedId ? this.store.workflow(selectedId, original.workspacePath ?? '') : undefined
      const minimalMode = workflowId === undefined ? original.minimalMode : workflowId === null || undefined
      const prefix = chat.messages.slice(0, index)
      const partial = prefix.find(item => item.id === chat.activeAssistantId)
      if (partial) partial.text ||= partial.liveText?.trim() ?? ''
      for (const item of prefix) {
        interruptSubagents(item, '本轮回复已被编辑中断。')
      }
      const choice = original.modelChoice ?? managerTurnChoice.getStore()
      const now = new Date().toISOString()
      const message = { ...original, id: requestId, text, workflowId: selected?.id, minimalMode, editedFrom: originalId, modelChoice: choice, createdAt: now }
      delete message.forwardedChatId
      const next: ManagerChat = {
        ...(chat.projectOrigin && { projectOrigin: chat.projectOrigin }),
        id, title: index ? chat.title : [...text.replace(/\s+/g, ' ')].slice(0, 36).join(''),
        status: 'pending', activeRequestId: requestId, workspacePath: original.workspacePath,
        modelChoice: chat.modelChoice, messages: [...prefix, message], updatedAt: now,
        latestReplyId: prefix.some(item => item.id === chat.latestReplyId) ? chat.latestReplyId : undefined,
        memory: prefix.some(item => item.id === chat.memory?.throughId) ? chat.memory : undefined,
      }
      const removed = chat.messages.slice(index)
      const keptRuns = new Set(prefix.flatMap(item => item.runId && this.store.hasRun(item.runId) ? [item.runId] : []))
      const removedRuns = new Set(removed.flatMap(item => item.runId && this.store.hasRun(item.runId) && !keptRuns.has(item.runId) ? [item.runId] : []))
      const removedUsers = removed.filter(item => item.role === 'user').map(item => item.id)
      const withdraw = this.runner.stageWithdrawal(keptRuns, new Set(removedUsers))
      const cancellations = Array.from(removedRuns, runId => this.runner.stageCancellation(runId))
      const pausedRuns = chat.paused?.runIds.filter(runId => keptRuns.has(runId)) ?? []
      if (selected && pausedRuns.length) next.paused = { manager: false, runIds: pausedRuns }
      else for (const runId of pausedRuns) this.runner.resume(runId)
      const removedContextOwners = removed.filter(item => item.role === 'assistant')
        .flatMap(item => [item.id, ...(item.subagents ?? []).map(run => run.subagentId)])
      this.store.forgetContextText(id, removedContextOwners)
      this.store.forgetModelSteps(id, removed.map(item => item.id))
      this.store.saveChat(next)
      return { chat: next, message, selected, cancellations, withdraw }
    })
    if (result.message) {
      // Commit the replacement before abort listeners or delayed callbacks can checkpoint.
      result.withdraw()
      this.active.delete(id)
      active?.controller.abort()
      for (const cancellation of result.cancellations) cancellation.stop?.()
      const start = () => this.startTurn(result.chat, result.selected)
      if (result.message.modelChoice) managerTurnChoice.run(result.message.modelChoice, start)
      else start()
    }
    return result.chat
  }

  shutdown() {
    this.closed = true
    for (const [id, turn] of this.active) {
      turn.controller.abort()
      this.fail(id, turn, '服务已停止，本次规划中断。可以重新发送任务。')
    }
    this.active.clear()
    return Promise.all([...this.browserRuns].map(browser => browser.close()))
  }

  private fail(id: string, turn: PendingTurn, error: string) {
    this.store.transaction(() => {
      const chat = this.get(id)
      if (chat.status === 'pending' && chat.activeRequestId === turn.requestId) {
        this.store.saveChat({ ...chat, activeRequestId: undefined, activeAssistantId: undefined, status: 'error', error, updatedAt: new Date().toISOString() })
      }
    })
  }

  private async prepareTurn(chat: ManagerChat, signal: AbortSignal, selected: Workflow | undefined, onActivity: (label: string) => void, execution: ManagerExecution, acceptSteering: Parameters<typeof planTurn>[0]['acceptSteering']) {
    const discovery = await this.discover()
    signal.throwIfAborted()
    const runIds = new Set(chat.messages.flatMap(message => message.runId && this.store.hasRun(message.runId) ? [message.runId] : []))
    const request: Parameters<typeof planTurn>[0] = {
      execution, memory: chat.memory, saveMemory: memory => {
        signal.throwIfAborted()
        this.store.transaction(() => {
          const current = this.get(chat.id)
          if (current.activeRequestId === chat.activeRequestId) this.store.saveChat({ ...current, memory })
        })
      },
      messages: chat.messages, runs: [...runIds].map(id => this.runner.snapshot(id)), discovery, signal, onActivity,
      workspacePath: chat.messages.findLast(item => item.role === 'user')?.gitRepository ? execution.cwd : chat.workspacePath,
    }
    if (!selected && chat.messages.findLast(item => item.role === 'user')?.minimalMode) {
      if (!discovery.agents.some(agent => agent.id === 'pi' && agent.available))
        return { kind: 'reply' as const, text: '请先在「供应商」中添加或导入配置，再继续对话。' }
      return { kind: 'normal' as const, ...await prepareNormalTurn(request) }
    }
    return withFileAccess(chat.id, chat.activeRequestId!, () => this.planner({
      ...request, acceptSteering: selected && acceptSteering, attachmentContent: attachmentBlocks(this.store, recentAttachments(chat.messages)),
      workflows: selected ? [selected] : this.store.workflows(chat.workspacePath ?? ''), selectedWorkflowId: selected?.id,
    }), () => this.store.permissionMode)
  }

  private async withBrowser<T>(id: string, signal: AbortSignal, work: (browser: EgoBrowserRun) => Promise<T>) {
    const browser = new EgoBrowserRun(id, signal, true)
    this.browserRuns.add(browser)
    try { return await work(browser) }
    finally {
      await browser.close()
      this.browserRuns.delete(browser)
    }
  }

  private async respond(chat: ManagerChat, turn: PendingTurn, selected?: Workflow) {
    const { signal } = turn.controller
    for (;;) {
      turn.notificationRunIds = chat.messages.flatMap(item =>
        item.runId && this.store.hasRun(item.runId) && (!selected || item.workflowId === selected.id) ? [item.runId] : [])
      const requestUser = chat.messages.findLast(item => item.role === 'user')!
      // A new project's initial task includes a model-written handoff, not a user instruction.
      turn.desktopRequest = (chat.projectOrigin && requestUser.id === 'initial') || chat.reviewRequestId === requestUser.id
        ? undefined : requestUser
      let userId = requestUser.id
      turn.coordination = selected ? { runner: this.runner, messageId: () => userId } : undefined
      let replyAfterId = userId
      const newReply = (): ManagerMessage => ({ id: 'assistant:' + randomUUID(), role: 'assistant', text: '', createdAt: new Date().toISOString() })
      let reviewRequestId = chat.reviewRequestId
      let message = newReply()
      let checkpoint = 0
      let progressTimer: ReturnType<typeof setTimeout> | undefined
      const helperOwners = new Map<string, ManagerMessage>()
      const saveProgress = () => {
        clearTimeout(progressTimer)
        progressTimer = undefined
        if (this.active.get(chat.id) !== turn) return false
        const current = this.get(chat.id)
        if (current.activeRequestId !== turn.requestId) return false
        for (const item of current.messages) {
          const owner = helperOwners.get(item.id)
          if (owner) item.subagents = owner.subagents
        }
        putReply(current.messages, replyAfterId, message)
        this.store.saveChat({ ...current, reviewRequestId, activeAssistantId: message.id })
        checkpoint = Date.now()
        turn.revision++
        turn.changed.abort()
        turn.changed = new AbortController()
        return true
      }
      const helpers = new Map<string, { replyId: string; run: import('../shared/types').SubagentRun }>()
      const onSubagent: StartSubagent = record => {
        helpers.set(record.subagentId, { replyId: message.id, run: record })
        helperOwners.set(message.id, message)
        ;(message.subagents ??= []).push(record)
        saveProgress()
        // Progress stays with the reply that launched the helper, even after user steering.
        return change => {
          const delay = checkpoint + 350 - Date.now()
          if (change !== 'text' || delay <= 0) saveProgress()
          else progressTimer ??= setTimeout(saveProgress, delay)
        }
      }
      turn.checkpoint = () => {
        if (!message.contextWindow && !message.liveText && !message.activities?.length && !message.subagents?.length) return
        message.text = message.liveText?.trim() ?? ''
        saveProgress()
      }
      const continueAfter = (user?: ManagerMessage, completedReply?: string) => {
        // Pi accepts steering between model steps, after the previous tool batch.
        // Flush the last uncheckpointed tokens before switching reply segments.
        const current = this.get(chat.id)
        if (completedReply || message.toolCalls?.length || message.contextWindow || message.liveText || message.subagents?.length || message.activities?.some(entry => entry.tool || !transientPhases.has(entry.message))) {
          message.text = completedReply ?? (message.liveText?.trim() || '')
          putReply(current.messages, replyAfterId, message)
          if (message.text) {
            message.deliveredAt = new Date().toISOString()
            current.latestReplyId = message.id
          }
          replyAfterId = message.id
        } else {
          current.messages = current.messages.filter(item => item.id !== message.id)
        }
        this.store.saveChat({ ...current, activeAssistantId: undefined })
        if (user) {
          userId = user.id
          replyAfterId = user.id
        }
        message = newReply()
        checkpoint = 0
      }
      const onActivity = (label: string) => {
        if (!signal.aborted && appendManagerActivity(message, label)) saveProgress()
      }
      const onText = (delta: string) => {
        if (!delta || signal.aborted) return
        appendText(message, delta)
        const delay = checkpoint + 350 - Date.now()
        if (delay <= 0) saveProgress()
        else progressTimer ??= setTimeout(saveProgress, delay)
      }
      const workspace = this.workspaceFor(chat, selected?.workspacePath)
      turn.onContext = (latest, newRequest, subagentId) => {
        if (signal.aborted) return
        const helper = subagentId ? helpers.get(subagentId) : undefined
        if (subagentId && !helper) return
        const owner = helper?.run ?? message
        owner.contextWindow = updateContext(owner.contextWindow, latest, newRequest)
        const request = latest.detailId
        const captured = newRequest && request ? contextRequestText(chat.id, request) : undefined
        if (request && captured) {
          const saved = this.store.transaction(() => {
            if (!saveProgress()) return false
            this.store.saveContextText(chat.id, subagentId ?? message.id, request, captured.items)
            return true
          })
          if (saved) captured.replyId = helper?.replyId ?? message.id
        } else saveProgress()
      }
      if (!chat.workspacePath && !selected?.workspacePath) await mkdir(workspace, { recursive: true, mode: 0o700 })
      const cwd = requestUser.gitRepository
        ? await resolveGitSubmodule(workspace, requestUser.gitRepository, signal)
        : resolveWorkspacePath(workspace)!
      turn.reportHistory = subagentHistory(this.store, chat, cwd)
      const plan = await this.withBrowser(chat.id, signal, async browser => {
        const scope = chatScope(chat)
        const controlTool = !selected ? alphaControlTool(this.store, scope, this.projectRoot,
          (name, task) => this.initializeProject(chat.id, userId, name, task, turn),
          (toolCallId) => this.createChat(chat.id, userId, turn, toolCallId)) : undefined
        const language = replyLanguage(this.store.clientPreferences[replyLanguageKey(scope)])
        const execution = { replyLanguage: language, chatId: chat.id, cwd, browserTools: browser.tools, onSubagent, controlTool, queryTool: projectAgentTool(this.store) }
        const inbox = turn.inbox = new Inbox(() => {
          if (!signal.aborted && message.liveText?.trim()) continueAfter()
        }, () => {
          appendText(message, (message.liveText?.trim() ? '\n\n' : '') + '本条回复失败，后台任务继续运行。')
          saveProgress()
          return message.liveText
        })
        const acceptSteering = (onReceived?: (item: ManagerMessage) => void) => {
          const steer = turn.steer = (item: ManagerMessage) => {
            // A changed selection starts a new turn with its own workflow context.
            if (item.workflowId !== selected?.id) return
            inbox.send(item.text, received => {
              if (!received || signal.aborted) return
              onReceived?.(item)
              continueAfter(item)
              turn.queued = turn.queued.filter(queued => queued.id !== item.id)
              if (!turn.queued.length) turn.desktopRequest = item
            }, attachmentBlocks(this.store, item.attachments))
          }
          for (const item of turn.queued) steer(item)
          return () => { turn.steer = undefined }
        }
        try {
          const direct = await this.prepareTurn(chat, signal, selected, onActivity, execution, acceptSteering)
          signal.throwIfAborted()
          if (direct.kind !== 'normal' && direct.kind !== 'direct') {
            message.text = direct.text
            if (direct.kind === 'question') message.kind = 'question'
            return direct
          }
          acceptSteering(direct.kind === 'normal' ? direct.onSteer : undefined)
          const attachments = recentAttachments(chat.messages)
          const history = direct.kind === 'normal'
            ? normalModelHistory(this.store, chat.id, cwd, direct.historyMessages, () => userId, direct.archivedUserIds, {
              replyId: () => message.id, header: direct.historyHeader, workspacePath: requestUser.workspacePath, attachments,
            }) : undefined
          const preferences = this.store.clientPreferences
          const languageForReply = replyLanguage(preferences[replyLanguageKey(scope)])
          const output = await withFileAccess(chat.id, turn.requestId, () => this.executeDirect('pi', direct.input, cwd, signal, {
            ...execution, workspacePath: requestUser.gitRepository ? cwd : chat.workspacePath, history, replyLanguage: languageForReply,
            autoReview: !reviewRequestId && commitEnabled('autoReview', preferences[commitKey('autoReview')]), ...(direct.kind === 'normal' ? { creationTool: direct.creationTool } : { desktopOnly: direct.desktopOnly }),
            onReviewStart: reply => this.store.transaction(() => {
              const question = chat.workspacePath ? replyQuestion(reply) : undefined
              if (question) message.kind = 'question'
              if (message.toolCalls?.length) message.workspacePath = cwd
              reviewRequestId = requestUser.id
              turn.desktopRequest = undefined
              continueAfter(undefined, question ?? reply)
              const noticeLanguage = languageForReply === 'auto' ? displayLanguage(preferences[displayLanguageKey]) : languageForReply
              appendText(message, noticeLanguage === 'en' ? 'I’ll review the changes now.\n\n' : '我现在开始审查本轮改动。\n\n')
              saveProgress()
            }),
            onActivity, onText, attachmentContent: attachmentBlocks(this.store, attachments),
          }), () => this.store.permissionMode)
          const created = direct.kind === 'normal' ? direct.getCreated() : undefined
          const question = !created && chat.workspacePath ? replyQuestion(output) : undefined
          if (question) message.kind = 'question'
          message.text = created?.text ?? question ?? output
          if (direct.kind === 'direct') message.workspacePath = cwd
          return created ?? direct
        } finally {
          turn.steer = undefined
          turn.inbox = undefined
          inbox.close()
        }
      })
      signal.throwIfAborted()
      if (message.toolCalls?.length) message.workspacePath = cwd
      if ((plan.kind === 'save' || plan.kind === 'launch' || plan.kind === 'reuse') && turn.queued.length) {
        const latest = turn.queued.splice(0).at(-1)!
        clearTimeout(progressTimer)
        continueAfter(latest)
        chat = this.get(chat.id)
        selected = latest.workflowId ? this.store.workflow(latest.workflowId, latest.workspacePath ?? '') : undefined
        continue
      }
      clearTimeout(progressTimer)
      const finish = () => {
        const current = this.get(chat.id)
        message.deliveredAt = new Date().toISOString()
        putReply(current.messages, replyAfterId, message)
        chat = {
          ...current, reviewRequestId: undefined, latestReplyId: message.id, updatedAt: message.deliveredAt, activeAssistantId: undefined,
          status: turn.queued.length ? 'pending' : current.paused ? 'paused' : 'ready', activeRequestId: turn.queued.length ? turn.requestId : undefined,
        }
        this.store.saveChat(chat)
      }
      if (plan.kind === 'save') {
        const savedPlan = plan
        this.store.transaction(() => {
          const saved = this.store.create(savedPlan.workflow, savedPlan.public ? undefined : chat.workspacePath)
          message.workflowId = saved.id
          message.workflowSave = 'saved'
          finish()
        })
      } else if (plan.kind === 'launch' || plan.kind === 'reuse') {
        const persist = plan.kind === 'launch' && plan.persist
        const creating = plan.kind === 'launch'
        const project = persist === 'workspace' || (!persist && plan.kind === 'launch' && plan.projectDependency) ? chat.workspacePath : undefined
        const workflow = creating ? { ...plan.workflow, workspacePath: project } : plan.workflow
        this.runner.start(workflow, plan.input, run => {
          if (persist) {
            this.store.create(workflow, project)
            message.workflowSave = 'saved'
          } else if (creating) message.workflowSave = 'pending'
          else if (this.store.workflow(workflow.id).updatedAt !== workflow.updatedAt) {
            throw new HttpError(409, '当前 Agent 回复期间工作流已更新，请重新发送消息以使用最新版本。')
          }
          message.workflowId = run.workflowId
          message.runId = run.id
          finish()
        }, undefined, recentAttachments(this.get(chat.id).messages), chat.workspacePath ?? workflow.workspacePath ?? cwd, plan.kind === 'reuse' ? plan.assignments : undefined)
      } else this.store.transaction(finish)
      if (!turn.queued.length) return
      const last = turn.queued.splice(0).at(-1)!
      selected = last.workflowId ? this.store.workflow(last.workflowId, last.workspacePath ?? '') : undefined
    }
  }
}
