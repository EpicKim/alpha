import { chatScope, scheduleChatPrefix, scheduleScope } from '../shared/schedule'
import { ScheduleBall } from './ScheduleBall'
import { t } from './locale'
import { getPreference, setPreference } from './client-preferences'
import { WorkflowMentionInput } from './WorkflowMentionInput'
import { UserAvatar } from './UserProfile'
import { workspaceAgentName } from '../shared/workspace'
import { createContext, useContext, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { ArrowDown, ArrowUp, ArrowUpRight, ChevronDown, FilePenLine, History, Monitor, Pause, Play, Plus, SquarePen, Workflow as FlowIcon, X } from 'lucide-react'
import { latestMessagePreview, type ManagerChat, type ManagerMessage, type ManagerSummary } from '../shared/manager'
import type { ManagerChoice } from '../shared/manager-models'
import { workflowSubagentAlias } from '../shared/agent-alias'
import { runSummaryText } from '../shared/run-summary'
import type { Discovery, Run, Workflow } from '../shared/types'
import type { AnswerRun } from './RunQuestions'
import { SubagentDots, SubagentView } from './Subagents'
import { AgentMarkdown } from './AgentMarkdown'
import { AgentTranscript, WorkflowSubagentTranscript } from './AgentTranscript'
import { AgentAvatar } from './WorkspacePicker'
import { FileWorkspace } from './FilePreview'
import { MediaScope } from './Media'
import { ManagerModelPicker, useChatModelChoice } from './ManagerModelPicker'
import { ChatAttachments, readAttachments, type ComposerAttachment } from './ChatAttachments'
import { TerminalPanel } from './TerminalPanel'
import { FileAccessDialog } from './FileAccessDialog'
import type { FileQuestion } from '../shared/file-access'
import { ManagerPreview } from './ManagerPreview'
import { PanelWorkspace, usePanelExpansion, WorkspacePanel } from './WorkspacePanel'
import { WorkspaceMenu } from './WorkspaceMenu'
import { WorkspaceDirectoryPanel } from './WorkspaceDirectoryPanel'
import { ManagerGitPanel } from './ManagerGitPanel'
import { AgentBadge, Status, NodeSettings, statusNames } from './ui'
import { api, isActiveRun } from './workspace'
import { WorkspaceAgentsEditor } from './WorkspaceAgentsEditor'
import { workspaceChats, workspaceKey, type WorkspaceHistory } from './manager-workspaces'
import './manager.css'
import './manager-popups.css'

interface ManagerProps {
  providerReminder?: string
  modelCatalogVersion?: Discovery['configs']
  onRead: (id: string, replyId: string) => Promise<void>
  runs: Run[]
  workflows: Workflow[]
  onRefresh: () => Promise<void>
  watchRun: (id: string) => (() => void) | undefined
  onOpenWorkflow: (id: string) => void
  onAnswer: AnswerRun
}

const storagePrefix = 'alpha.manager.'
function read(key: string): string {
  try { return sessionStorage.getItem(storagePrefix + key) ?? '' } catch { return '' }
}
function write(key: string, value: string) {
  try {
    if (value) sessionStorage.setItem(storagePrefix + key, value)
    else sessionStorage.removeItem(storagePrefix + key)
    return true
  } catch { return false }
}
export function moveChatSelection(from: string, to: string) {
  if (workspaceKey(from) === workspaceKey(to)) return
  for (const prefix of ['selected.', 'new.']) {
    const oldKey = prefix + workspaceKey(from)
    const value = read(oldKey) || (prefix === 'selected.' && getPreference(storagePrefix + oldKey)) || ''
    if (write(prefix + workspaceKey(to), value)) write(oldKey, '')
  }
}
const minimalWorkflowChoice = 'mode:minimal'
function reserveDraft(scope: string) {
  const existing = read('new.' + scope)
  if (existing) return existing
  const next = (scope === scheduleScope ? scheduleChatPrefix : '') + crypto.randomUUID()
  write('workflow.' + next, minimalWorkflowChoice)
  write('new.' + scope, next)
  return next
}
type TurnOptions = Pick<ManagerMessage, 'workflowId' | 'minimalMode'>
type Attempt = TurnOptions & { fromHistory?: boolean; attachments?: ComposerAttachment[]; requestId: string; text: string; workspacePath?: string; modelChoice?: ManagerChoice }
// A large pending upload can exceed sessionStorage's quota. Keep it across chat switches.
const memoryAttempts = new Map<string, Attempt>()
function saveAttempt(id: string, attempt: Attempt | null) {
  const key = 'attempt.' + id
  memoryAttempts.delete(id)
  if (!write(key, attempt ? JSON.stringify(attempt) : '') && attempt) {
    write(key, '')
    memoryAttempts.set(id, attempt)
  }
}

function sameAttachments(items: ComposerAttachment[], previous: ComposerAttachment[] = []) {
  return items === previous || (items.length === previous.length && items.every((item, i) => {
    const other = previous[i]
    if ('id' in item) return 'id' in other && item.id === other.id
    return 'data' in other && item.name === other.name && item.type === other.type && item.data === other.data
  }))
}

function readAttempt(id: string): Attempt | null {
  const pending = memoryAttempts.get(id)
  if (pending) return pending
  try {
    const result = JSON.parse(read('attempt.' + id))
    if (typeof result?.requestId === 'string' && typeof result?.text === 'string') return result
  } catch { /* An unsent draft has no attempt yet. */ }
  return null
}
type AttachmentDraft = { items: ComposerAttachment[]; reading: boolean }
const emptyAttachmentDraft: AttachmentDraft = { items: [], reading: false }
const attachmentDrafts = new Map<string, AttachmentDraft>()
const attachmentChanges = new EventTarget()
function attachmentDraft(id: string) {
  return attachmentDrafts.get(id) ?? emptyAttachmentDraft
}
function updateAttachmentDraft(id: string, draft: AttachmentDraft, keepEmpty = false) {
  if (draft.items.length || draft.reading || keepEmpty) attachmentDrafts.set(id, draft)
  else attachmentDrafts.delete(id)
  attachmentChanges.dispatchEvent(new Event(id))
}
// Returning to a conversation while its POST is still in flight must see its acknowledgement.
const sendingRequests = new Map<string, Promise<ManagerChat>>()

// Derive the color from the node ID so live and historical turns use the same avatar.
function nodeAvatarColor(id: string) {
  const palette = ['#087e77', '#b45529', '#ae4663', '#47743d', '#926228', '#347585', '#a44941', '#637335']
  let hash = 0
  for (const char of id) hash = (Math.imul(31, hash) + char.charCodeAt(0)) >>> 0
  return palette[hash % palette.length]
}

const AgentDetailAction = createContext<((path: string) => void) | null>(null)

function ChatAvatar({ role, name, subagentId }: { role: 'user' | 'assistant' | 'node'; name?: string; subagentId?: string }) {
  const openDetail = useContext(AgentDetailAction)
  const scope = useContext(PanelWorkspace)
  const directory = useContext(FileWorkspace)
  const path = scope === scheduleScope ? scope : directory
  if (role === 'assistant' && openDetail) return <button type="button" className="mgr-avatar mgr-profile" aria-label={t(`${name} 的 Agent 详情`, `Agent details for ${name}`)} aria-haspopup="dialog" onClick={() => openDetail(path)}>
    <AgentAvatar path={path} />
  </button>
  if (role === 'user') return <span className="mgr-avatar mgr-avatar-user"><UserAvatar /></span>
  const initials = Array.from(name || 'subagent').slice(0, 2).join('')
  return <span aria-hidden="true" className={'mgr-avatar mgr-avatar-' + role}
    style={subagentId ? { backgroundColor: nodeAvatarColor(subagentId) } : undefined}>{initials}</span>
}

function WorkflowNodes({ run, onAnswer }: { run: Run; onAnswer?: AnswerRun }) {
  const turns = [...run.subagents].sort((a, b) => (a.startOrder ?? Infinity) - (b.startOrder ?? Infinity))
  return turns.map(node => <article key={node.subagentId} data-node-id={node.subagentId} className={'mgr-message mgr-agent mgr-turn-' + node.status} aria-label={workflowSubagentAlias(node)}>
    <div className="mgr-author mgr-output-head"><ChatAvatar role="node" name={workflowSubagentAlias(node)} subagentId={node.subagentId} /><strong>{workflowSubagentAlias(node)}</strong><SubagentDots owner={node} label={workflowSubagentAlias(node)} /><AgentBadge id={node.historicalAgent ?? node.agent} /><Status status={node.status} /></div>
    {node.loop && <NodeSettings node={node} />}
    <WorkflowSubagentTranscript node={node} label={workflowSubagentAlias(node)} submitOnEnter onAnswer={onAnswer && ((id, answer) => onAnswer(run.id, id, answer))} />
    {node.error && <p className="mgr-node-error">{node.error}</p>}
  </article>)
}

type OpenQueue = (runId: string, subagentId: string, trigger: HTMLButtonElement) => void

function WorkflowQueue({ run, runs, selectedNodeId, onOpen, onSelectRun }: {
  run: Run
  runs: Run[]
  selectedNodeId?: string
  onOpen: OpenQueue
  onSelectRun: (runId: string) => void
}) {
  const currentNode = run.subagents.find(node => node.status === 'waiting')
    ?? run.subagents.find(node => node.status === 'running' || node.status === 'paused')
    ?? run.subagents.find(node => node.status === 'failed')
    ?? run.subagents.findLast(node => node.startOrder !== undefined)
    ?? run.subagents[0]
  return <div className="mgr-workflow-dock">
    <div className="mgr-dock-title">
      <FlowIcon size={14} aria-hidden="true" /><span title={run.workflowName}>{run.workflowName}</span>
      <Status status={run.status} />
      {runs.length > 1 && <>
        <ChevronDown size={12} aria-hidden="true" />
        <select aria-label={t('查看工作流运行', 'View workflow run')} value={run.id} onChange={event => onSelectRun(event.target.value)}>
          {runs.map((item, i) => <option key={item.id} value={item.id}>{runs.length - i} · {item.workflowName} · {statusNames[item.status]}</option>)}
        </select>
      </>}
    </div>
    <div className="mgr-queue-scroll">
      <div key={run.id} className="mgr-node-queue" role="group" aria-label={run.workflowName + t('subagent 队列', ' subagent queue')}>
        {run.subagents.map(node => {
          const name = workflowSubagentAlias(node)
          const state = statusNames[node.status]
          return <button type="button" key={node.subagentId} className="mgr-queue-node" data-status={node.status} data-current={node === currentNode} data-started={node.startOrder !== undefined}
            title={name + ' · ' + state} aria-label={t(`查看${name}，${state}`, `View ${name}, ${state}`)} aria-expanded={selectedNodeId === node.subagentId} aria-controls="mgr-workflow-pane"
            onClick={event => onOpen(run.id, node.subagentId, event.currentTarget)}>
            <span className="mgr-queue-dot" aria-hidden="true" />
            <span className="mgr-queue-caption"><strong>{name}</strong>{node === currentNode && <small>{state}</small>}</span>
          </button>
        })}
      </div>
    </div>
  </div>
}

function WorkflowMessages({ name, message, runs, workflows, onOpenWorkflow, watchRun, chatId, onRefresh,
}: Pick<ManagerProps, 'runs' | 'workflows' | 'onOpenWorkflow' | 'watchRun' | 'onRefresh'> & {
  name: string
  message: ManagerMessage
  chatId: string
}) {
  const run = runs.find(item => item.id === message.runId)
  const flow = workflows.find(item => item.id === (message.workflowId ?? run?.workflowId))
  const [deciding, setDeciding] = useState(false)
  const [saveError, setSaveError] = useState('')
  const [decision, setDecision] = useState<ManagerMessage['workflowSave']>()
  const workflowSave = decision ?? message.workflowSave
  async function decide(save: boolean) {
    if (!message.runId || deciding) return
    setDeciding(true)
    setSaveError('')
    try {
      await api('/manager/chats/' + chatId + '/runs/' + message.runId + '/workflow-save', 'PUT', { save })
      setDecision(save ? 'saved' : 'dismissed')
      if (save) await onRefresh()
    }
    catch (error) { setSaveError((error as Error).message) }
    finally { setDeciding(false) }
  }
  const activeId = run && isActiveRun(run) ? run.id : undefined
  useEffect(() => { if (activeId) return watchRun(activeId) }, [activeId, watchRun])
  const summary = useMemo(() => message.workflowResult ?? (run && runSummaryText(run)), [run, message.workflowResult])
  return <>
    <article className="mgr-message mgr-assistant"><div className="mgr-author"><ChatAvatar role="assistant" name={name} />{name}<SubagentDots owner={message} label={name} /></div>
      <AgentTranscript {...message} output={message.text} label={name} />
      {!message.runId && flow && <div className="mgr-links"><button onClick={() => onOpenWorkflow(flow.id)}>{t('打开工作流 ', 'Open workflow ')}<ArrowUpRight size={13} /></button></div>}
    </article>
    {summary && <article className="mgr-message mgr-assistant mgr-summary" aria-label={t(`${name} 总结`, `Summary from ${name}`)}><div className="mgr-author"><ChatAvatar role="assistant" name={name} />{name}</div><h3>{t('总结', 'Summary')}</h3><AgentMarkdown text={summary} />
      {workflowSave === 'pending' && <div className="mgr-result"><AgentMarkdown text={t('要保存这个工作流吗？', 'Save this workflow?')} />
        <div className="mgr-links"><button disabled={deciding} onClick={() => void decide(true)}>{t('保存工作流', 'Save workflow')}</button>
          <button disabled={deciding} onClick={() => void decide(false)}>{t('不保存', 'Don’t save')}</button></div></div>}
      {workflowSave === 'saved' && <AgentMarkdown text={t('已保存工作流。', 'Workflow saved.')} />}
      {saveError && <p className="mgr-error" role="alert">{saveError}</p>}
    </article>}
  </>
}

const transcriptPositions = new Map<string, { top: number; following: boolean }>()

function useFollowOutput(enabled: string | boolean = true, messages?: ManagerMessage[], positionKey?: string) {
  const feed = useRef<HTMLDivElement>(null)
  const content = useRef<HTMLDivElement>(null)
  const lastFeed = useRef<string | boolean>(false)
  const following = useRef(true)
  const [showJump, setShowJump] = useState(false)
  const jumpToLatest = useCallback(() => {
    following.current = true
    setShowJump(false)
    if (feed.current) feed.current.scrollTop = feed.current.scrollHeight
  }, [])
  useLayoutEffect(() => {
    const viewport = feed.current
    if (!enabled || !viewport || !content.current) {
      lastFeed.current = false
      return
    }
    const bottom = () => Math.max(0, viewport.scrollHeight - viewport.clientHeight)
    let previousBottom = bottom()
    const sync = () => {
      // A queued scroll can arrive after new output grows but before ResizeObserver runs.
      // Reaching the previous bottom still counts as following the latest output.
      const end = bottom()
      const pinned = viewport.scrollTop >= (following.current ? Math.min(previousBottom, end) : end) - 2
      following.current = pinned
      setShowJump(!pinned)
      if (pinned && end !== previousBottom) viewport.scrollTop = end
      previousBottom = end
      if (positionKey) transcriptPositions.set(positionKey, { top: viewport.scrollTop, following: pinned })
    }
    const saved = positionKey && transcriptPositions.get(positionKey)
    if (lastFeed.current !== enabled && saved) {
      following.current = saved.following
      viewport.scrollTop = saved.following ? bottom() : saved.top
      setShowJump(!saved.following)
    }
    else if (lastFeed.current !== enabled) jumpToLatest()
    else sync()
    lastFeed.current = enabled
    // Manual expansion should keep the disclosure in view, even at the old bottom.
    const onDisclosure = (event: MouseEvent) => {
      if (event.target instanceof Element && event.target.closest(
        '.agent-tool:not([open]) > summary, .agent-process-toggle[aria-expanded="false"], .agent-code-toolbar [aria-expanded="false"]',
      )) following.current = false
    }
    viewport.addEventListener('click', onDisclosure, true)
    viewport.addEventListener('scroll', sync)
    const observer = new ResizeObserver(sync)
    observer.observe(content.current)
    observer.observe(viewport)
    return () => {
      observer.disconnect()
      viewport.removeEventListener('click', onDisclosure, true)
      viewport.removeEventListener('scroll', sync)
    }
  }, [enabled, jumpToLatest, positionKey])
  // An append can replace the active assistant block and clear the composer in
  // one commit. Align before paint, while we still know the pre-update intent.
  useLayoutEffect(() => {
    if (messages && following.current && feed.current) feed.current.scrollTop = feed.current.scrollHeight
  }, [messages])
  return { feed, content, showJump, jumpToLatest }
}

// Keep recent conversations available for an immediate panel restore between workspace switches.
const conversationSnapshots = new Map<string, ManagerChat>()

function Conversation({ id, summary, workspacePath, onSummary, onNewChat, onSelectChat, chatHistory, onPanelWork, ...props }: ManagerProps & {
  id: string; summary?: ManagerSummary; workspacePath: string; onPanelWork: (id: string, open: boolean, animate: boolean) => void
  onSummary: (summary: Omit<ManagerSummary, 'workflowRunning'>) => void
  onSelectChat: (target: string | ManagerChat) => Promise<void>
  onNewChat: () => void
  chatHistory: ReactNode
}) {
  const [chat, setChat] = useState<ManagerChat | null>(() => conversationSnapshots.get(id) ?? null)
  useLayoutEffect(() => {
    if (!chat) return
    conversationSnapshots.delete(id)
    conversationSnapshots.set(id, chat)
    if (conversationSnapshots.size > 8) conversationSnapshots.delete(conversationSnapshots.keys().next().value!)
  }, [id, chat])
  const [edit, setEdit] = useState<{ id: string; text: string; requestId: string; workflowId?: string | null } | null>(null)
  const [editError, setEditError] = useState('')
  const [draft, setDraft] = useState(() => read('draft.' + id))
  const [workflowChoice, setWorkflowChoice] = useState(() => read('workflow.' + id) || minimalWorkflowChoice)
  const minimalMode = workflowChoice === minimalWorkflowChoice
  const workflowId = minimalMode ? undefined : workflowChoice || undefined
  const selected = props.workflows.find(workflow => workflow.id === workflowId)
  const conversationPath = chat ? chat.workspacePath ?? '' : workspacePath
  const projectKey = workspaceKey(conversationPath)
  const projectFlows = useMemo(() => projectKey
    ? props.workflows.filter(flow => workspaceKey(flow.workspacePath) === projectKey)
    : [], [props.workflows, projectKey])
  const missingWorkflow = !!workflowId && !selected
  const [sending, setSending] = useState(false)
  const [resuming, setResuming] = useState(() => sendingRequests.get(id))
  const [readError, setReadError] = useState('')
  const [sendError, setSendError] = useState('')
  const [retryRead, setRetryRead] = useState(0)
  const attempt = useRef<Attempt | null | undefined>(undefined)
  if (attempt.current === undefined) {
    attempt.current = readAttempt(id)
    const saved = attempt.current
    if (!attachmentDrafts.has(id) && !saved?.fromHistory && saved?.attachments?.length) {
      attachmentDrafts.set(id, { items: saved.attachments, reading: false })
    }
  }
  const subscribeAttachments = useCallback((notify: () => void) => {
    attachmentChanges.addEventListener(id, notify)
    return () => attachmentChanges.removeEventListener(id, notify)
  }, [id])
  const attachmentSnapshot = () => attachmentDraft(id)
  const { items: attachments, reading: readingFiles } = useSyncExternalStore(subscribeAttachments, attachmentSnapshot)
  const filePicker = useRef<HTMLInputElement>(null)

  async function addFiles(files: File[] | DataTransferItem[]) {
    const draft = attachmentSnapshot()
    if (draft.reading || !files.length || sendingNow.current || resuming || needsFirstRead) return
    updateAttachmentDraft(id, { ...draft, reading: true })
    try {
      const next = await readAttachments(files, draft.items)
      updateAttachmentDraft(id, { items: [...attachmentDraft(id).items, ...next], reading: false })
      setSendError('')
    } catch (error) {
      updateAttachmentDraft(id, { ...attachmentDraft(id), reading: false }, !!readAttempt(id))
      setSendError((error as Error).message)
    }
  }
  const sendingNow = useRef(false)
  const { feed: scroll, content: chatContent, showJump, jumpToLatest } = useFollowOutput(true, chat?.messages, 'chat:' + id)
  const refreshed = useRef('')
  const refresh = useRef(props.onRefresh)
  refresh.current = props.onRefresh
  const scope = chatScope({ id, workspacePath })
  const scheduled = scope === scheduleScope
  const models = useChatModelChoice(id, !summary && !chat, scope, chat?.modelChoice, props.modelCatalogVersion)
  const needsFirstRead = !!summary && !chat
  const modelChoice = needsFirstRead ? undefined : models.choice
  const [choiceFailure, setChoiceFailure] = useState<{ next: ManagerChoice; message: string }>()
  const hasManagerAgent = models.ready && !!modelChoice?.agent && !choiceFailure
  const choiceWrites = useRef(Promise.resolve())
  const generation = useRef(0)

  function changeDraft(text: string) { setDraft(text); write('draft.' + id, text) }
  const observedRequest = useRef<string | undefined>(chat?.status === 'pending' ? chat.messages.findLast(item => item.role === 'user')?.id : undefined)
  const accept = useCallback((next: ManagerChat) => {
    if (next.status === 'pending') observedRequest.current = next.messages.findLast(item => item.role === 'user')?.id
    const forwarded = next.messages.find(item => item.id === observedRequest.current)?.forwardedChatId
    if (forwarded) {
      observedRequest.current = undefined
      void onSelectChat(forwarded).catch(error => setSendError(error.message))
    }
    setReadError('')
    setChat(next)
    onSummary({ id: next.id, title: next.title, preview: latestMessagePreview(next.messages), updatedAt: next.updatedAt, status: next.status, workspacePath: next.workspacePath, projectOrigin: next.projectOrigin })
    const confirmed = attempt.current
    if (confirmed && next.messages.some(message => message.id === confirmed.requestId)) {
      attempt.current = null
      saveAttempt(id, null)
      if (!confirmed.fromHistory) {
        const draft = attachmentDraft(id)
        if (sameAttachments(draft.items, confirmed.attachments)) {
          updateAttachmentDraft(id, { ...draft, items: [] })
        }
        if (confirmed.workflowId) {
          if (read('workflow.' + id) === confirmed.workflowId) write('workflow.' + id, minimalWorkflowChoice)
          setWorkflowChoice(current => current === confirmed.workflowId ? minimalWorkflowChoice : current)
        }
        if (read('draft.' + id).trim() === confirmed.text) write('draft.' + id, '')
        setDraft(current => current.trim() === confirmed.text ? '' : current)
      }
    }
    const revision = next.status === 'ready' ? next.updatedAt : next.messages.findLast(item => item.runId)?.runId
    if (revision && refreshed.current !== revision) {
      refreshed.current = revision
      void refresh.current().catch(() => { refreshed.current = ''; setReadError(t('工作流状态刷新失败。', 'Could not refresh workflow status.')) })
    }
  }, [id, onSummary, onSelectChat])
  useEffect(() => {
    if (!resuming) return
    let active = true
    void resuming.then(next => { if (active) accept(next) }, e => { if (active) setSendError(e.message) })
      .finally(() => { if (active) setResuming(undefined) })
    return () => { active = false }
  }, [resuming, accept])
  const pending = chat?.status === 'pending'
  const tokenRate = pending && !readError ? chat.tokensPerSecond ?? 0 : 0
  const rootRequest = pending ? chat?.activeRequestId : undefined
  function changeModel(next: ManagerChoice) {
    const write = models.change(next)
    if (!write) return
    setChoiceFailure(undefined)
    const barrier = write.then(saved => {
      generation.current++
      setChat(current => current && { ...current, modelChoice: saved })
    })
    choiceWrites.current = barrier
    void barrier.catch((error: Error) => {
      if (choiceWrites.current === barrier) setChoiceFailure({ next, message: error.message })
    })
  }
  const needsRead = !!summary && (!chat || summary.updatedAt > chat.updatedAt || (
    summary.updatedAt === chat.updatedAt && !!summary.unreadReplyId && summary.unreadReplyId !== chat.latestReplyId
  ))
  const readingReply = useRef<string | undefined>(undefined)
  const { onRead } = props
  useEffect(() => {
    const replyId = summary?.unreadReplyId
    if (!replyId || replyId !== chat?.latestReplyId) return
    const acknowledge = () => {
      if (document.visibilityState !== 'visible' || document.querySelector('dialog[open]') || readingReply.current === replyId) return
      readingReply.current = replyId
      // The next list poll retries a failed receipt, including after a modal closes.
      void onRead(id, replyId).catch(() => {}).finally(() => {
        if (readingReply.current === replyId) readingReply.current = undefined
      })
    }
    acknowledge()
    document.addEventListener('visibilitychange', acknowledge)
    return () => document.removeEventListener('visibilitychange', acknowledge)
  }, [id, summary, chat?.latestReplyId, onRead])
  useEffect(() => {
    if ((needsFirstRead && models.restoringChat) || resuming || !(needsRead || pending) || readError) return
    let active = true
    let timer: ReturnType<typeof setTimeout>
    let cursor: string | undefined
    async function load() {
      const revision = generation.current
      try {
        const next = await api<ManagerChat & { progressCursor?: string }>('/manager/chats/' + id + (cursor ? '?since=' + encodeURIComponent(cursor) : ''))
        if (!active) return
        cursor = next.progressCursor
        if (revision === generation.current) accept(next)
        if (revision !== generation.current || next.status === 'pending') timer = setTimeout(load, cursor ? 0 : 850)
      } catch (error) { if (active) setReadError((error as Error).message) }
    }
    void load()
    return () => { active = false; clearTimeout(timer) }
  }, [id, needsFirstRead, models.restoringChat, needsRead, pending, rootRequest, readError, retryRead, accept, resuming])

  async function send(text: string, context: TurnOptions = { workflowId, minimalMode }, files = attachments, fromHistory = false) {
    const value = text.trim()
    if (context.workflowId && !props.workflows.some(flow => flow.id === context.workflowId)) {
      setSendError(t('工作流已删除，请重新选择后发送。', 'This workflow was deleted. Select another workflow before sending.'))
      return
    }
    if ((!value && !files.length) || attachmentSnapshot().reading || sendingNow.current || resuming || needsFirstRead || !hasManagerAgent) return
    sendingNow.current = true; setSending(true); setSendError(''); jumpToLatest()
    const path = conversationPath
    const previous = attempt.current
    const retry = previous && previous.text === value && workspaceKey(previous.workspacePath) === workspaceKey(path)
      && previous.workflowId === context.workflowId && !!previous.minimalMode === !!context.minimalMode
      && sameAttachments(files, previous.attachments)
    const request = retry ? { ...previous, modelChoice, fromHistory } : {
      requestId: crypto.randomUUID(), text: value, fromHistory, attachments: files.length ? files : undefined,
      workspacePath: path, workflowId: context.workflowId, minimalMode: context.minimalMode || undefined, modelChoice,
    }
    attempt.current = request
    saveAttempt(id, request)
    const ack = choiceWrites.current.then(() => api<ManagerChat>('/manager/chats/' + id + '/messages', 'POST', { ...request, requireExisting: !!(summary || chat) }))
    sendingRequests.set(id, ack)
    try {
      const next = await ack
      generation.current++
      accept(next)
    } catch (error) { setSendError((error as Error).message) }
    finally { sendingRequests.delete(id); sendingNow.current = false; setSending(false) }
  }
  async function saveEdit(original: ManagerMessage) {
    if (!edit || original.id !== edit.id || !edit.text.trim() || !hasManagerAgent || sendingNow.current || resuming) return
    sendingNow.current = true
    setSending(true)
    setEditError('')
    const ack = choiceWrites.current.then(() => api<ManagerChat>(`/manager/chats/${id}/messages/${original.id}`, 'PUT', {
      requestId: edit.requestId, text: edit.text.trim(), workflowId: edit.workflowId, modelChoice: original.modelChoice ?? modelChoice,
    }))
    sendingRequests.set(id, ack)
    try {
      const next = await ack
      generation.current++
      jumpToLatest()
      setEdit(null)
      setSendError('')
      attempt.current = null
      saveAttempt(id, null)
      accept(next)
    } catch (error) { setEditError((error as Error).message) }
    finally { sendingRequests.delete(id); sendingNow.current = false; setSending(false) }
  }
  const runRequests = new Map<string, ManagerMessage | undefined>()
  let lastUser: ManagerMessage | undefined
  for (const message of chat?.messages ?? []) {
    if (message.role === 'user') lastUser = message
    if (message.runId) runRequests.set(message.runId, lastUser)
  }
  const linkedRuns = props.runs.filter(run => runRequests.has(run.id))
  const executing = pending || linkedRuns.some(isActiveRun)
  const unfinished = linkedRuns.filter(run => isActiveRun(run) || run.status === 'paused')
  const paneKey = storagePrefix + 'pane.' + id
  const [pane, setPane] = useState<{ runId: string; subagentId: string; open: boolean } | null>(() => {
    try {
      const saved = JSON.parse(getPreference(paneKey) ?? 'null')
      return saved && typeof saved.runId === 'string' && typeof saved.subagentId === 'string'
        ? { runId: saved.runId, subagentId: saved.subagentId, open: true } : null
    } catch { return null }
  })
  const dockRuns = linkedRuns.filter(run => run.subagents.length).sort((a, b) => b.startedAt.localeCompare(a.startedAt))
  const [dockChoice, setDockChoice] = useState<{ runId: string; latestId: string }>()
  const latestId = dockRuns[0]?.id
  const paneRun = props.runs.find(run => run.id === pane?.runId)
  const split = !!pane?.open
  const animatePane = useRef(false)
  const chosenRun = dockChoice?.latestId === latestId ? dockRuns.find(run => run.id === dockChoice?.runId) : undefined
  const dockRun = (split ? paneRun : chosenRun) ?? dockRuns.find(isActiveRun) ?? dockRuns.find(run => run.status === 'paused') ?? dockRuns[0]
  const individual = !!dockRun && !!runRequests.get(dockRun.id)?.workflowId && !pending && !chat?.paused?.manager
  const currentRun = individual ? unfinished.find(run => run.id === dockRun?.id) : undefined
  const paused = currentRun ? currentRun.status === 'paused' : chat?.status === 'paused' || (chat?.status === 'error' && !!chat.paused)
  async function control(run = currentRun) {
    if (sendingNow.current || resuming) return
    sendingNow.current = true; setSending(true); setSendError('')
    const action = (run ? run.status === 'paused' : paused) ? 'resume' : 'pause'
    const ack = choiceWrites.current.catch(() => {}).then(() => api<ManagerChat>('/manager/chats/' + id + '/' + action, 'POST', run ? { runId: run.id } : {}))
    sendingRequests.set(id, ack)
    try {
      const next = await ack
      generation.current++
      accept(next)
      await refresh.current()
    } catch (error) { setSendError((error as Error).message) }
    finally { sendingRequests.delete(id); sendingNow.current = false; setSending(false) }
  }
  const controlButton = (paused || executing) && <button type="button" className="mgr-send" aria-label={paused ? t('继续', 'Resume') : t('暂停', 'Pause')} title={paused ? t('继续', 'Resume') : t('暂停', 'Pause')} disabled={sending || !!resuming || (individual && !currentRun)} onClick={() => void control()}>{paused ? <Play size={17} /> : <Pause size={17} />}</button>
  const empty = !chat?.messages.length && !needsFirstRead
  // The polling endpoint attaches permission prompts as synthetic messages.
  // Handle them at conversation level, not as assistant output in the log.
  const messages = chat?.messages.filter(message => !('fileAccess' in message))
  const usingComputer = (owner: Pick<ManagerMessage, 'activities'>) => owner.activities?.some(activity =>
    activity.tool?.name === 'computer_use' && activity.tool.state === 'running')
  const computerRun = individual ? linkedRuns.find(run => isActiveRun(run) && run.subagents.some(usingComputer)) : undefined
  const computerUse = computerRun || (pending && chat?.messages.some(usingComputer))
  const access = (chat?.messages.find(message => 'fileAccess' in message) as
    (ManagerMessage & { fileAccess: { chat: string; question: FileQuestion } }) | undefined)?.fileAccess
  const lastMessage = messages?.at(-1)
  const activeAssistantId = pending
    ? chat?.activeAssistantId ?? (lastMessage?.role === 'assistant' ? lastMessage.id : undefined)
    : undefined
  const paneElement = useRef<HTMLElement>(null)
  const closeButton = useRef<HTMLButtonElement>(null)
  const queueTrigger = useRef<HTMLButtonElement>(null)
  const focusRequested = useRef(false)
  function openQueue(runId: string, subagentId: string, trigger: HTMLButtonElement) {
    focusRequested.current = true
    animatePane.current = true
    queueTrigger.current = trigger
    setPane({ runId, subagentId, open: true })
    void setPreference(paneKey, JSON.stringify({ runId, subagentId })).catch(console.error)
  }
  function closePane() {
    animatePane.current = true
    void setPreference(paneKey, null).catch(console.error)
    setPane(current => current && { ...current, open: false })
    queueTrigger.current?.focus({ preventScroll: true })
  }
  useEffect(() => {
    if (!pane || pane.open) return
    // Release the transcript after its exit transition, unless the queue was reopened.
    const animations = paneElement.current?.getAnimations() ?? []
    void Promise.allSettled(animations.map(animation => animation.finished)).then(() =>
      setPane(current => current === pane ? null : current))
  }, [pane, split])
  useLayoutEffect(() => onPanelWork(id, split, animatePane.current), [onPanelWork, id, split])
  const { feed: nodeFeed, content: nodeContent } = useFollowOutput(split && paneRun ? paneRun.id : false, undefined, 'workflow:' + id + ':' + paneRun?.id)
  const focusedPane = useRef<typeof pane>(null)
  useLayoutEffect(() => {
    if (!focusRequested.current || !split || !pane || !nodeFeed.current || focusedPane.current === pane) return
    const feed = nodeFeed.current
    const node = feed.querySelector<HTMLElement>(`[data-node-id="${CSS.escape(pane.subagentId)}"]`)
    if (!node) return
    focusedPane.current = pane
    focusRequested.current = false
    if (animatePane.current) closeButton.current?.focus({ preventScroll: true })
    feed.scrollTop += node.getBoundingClientRect().top - feed.getBoundingClientRect().top
  }, [pane, split, paneRun, nodeFeed])
  const canCommit = hasManagerAgent && !sending && !resuming && !needsFirstRead && !pending && !paused && workspaceKey(workspacePath) === projectKey
  const name = workspaceAgentName(scheduled ? scheduleScope : conversationPath)
  return <FileWorkspace.Provider value={chat?.workspacePath ?? workspacePath}><MediaScope chatId={id}><SubagentView owners={[...(chat?.messages ?? []), ...linkedRuns.flatMap(run => run.subagents)]}>
      {scheduled && <div className="mgr-workspace-panels"><ScheduleBall openChat={onSelectChat} /></div>}
      {!scheduled && workspacePath && <div className="mgr-workspace-panels">
        <ManagerGitPanel key={workspacePath} workspacePath={workspacePath} session={{ modelChoice, available: !!canCommit }} />
        <WorkspaceDirectoryPanel workspacePath={workspacePath} />
      </div>}
    {pending && !readError && access?.chat === id && access.question.requestId === rootRequest && <FileAccessDialog key={access.question.id} chat={id} question={access.question} />}
      <header className="mgr-corners">
        {!scheduled && workspacePath && <WorkspaceAgentsEditor key={workspacePath} path={workspacePath} iconOnly />}
        <button type="button" className="btn primary" title={t('新对话', 'New chat')} aria-label={t('新对话', 'New chat')}
          disabled={sending || !!resuming || (needsFirstRead && !readError)} onClick={onNewChat}><SquarePen size={15} aria-hidden="true" /></button>
      </header>
      <div className={'mgr-conversation' + (empty ? ' mgr-empty' : '')}>
      {choiceFailure && <div className="mgr-error" role="alert"><span>{t('模型选择保存失败。', 'Could not save the model selection. ')}{choiceFailure.message}</span><button onClick={() => changeModel(choiceFailure.next)}>{t('重试保存', 'Retry save')}</button></div>}
      {models.error && <div className="mgr-error" role="alert"><span>{models.error}</span><button onClick={models.retry}>{t('重新加载', 'Reload')}</button></div>}
      <div className="mgr-transcript-frame">
      <div className="mgr-transcript" ref={scroll}>
        <div ref={chatContent}>
        <div className="mgr-inner" role="log" aria-label={t('对话内容', 'Chat messages')} aria-live="polite">
          {needsFirstRead && !readError && <p className="mgr-note">{t('正在读取对话…', 'Loading chat…')}</p>}
          {messages?.map(message => message.role === 'assistant' && (message.workflowId || message.runId) ? <WorkflowMessages name={name} key={message.id} message={message} chatId={id} {...props} /> : <article key={message.id} className={'mgr-message mgr-' + message.role}>
            <div className="mgr-author"><ChatAvatar role={message.role} name={name} />{message.role === 'user' ? t('我', 'Me') : message.kind === 'question' ? t(`${name} 提问`, `Question from ${name}`) : name}{message.role === 'assistant' && <SubagentDots owner={message} label={name} />}</div>
            {message.role === 'assistant' ? <AgentTranscript {...message} output={message.id === activeAssistantId ? undefined : message.text} active={message.id === activeAssistantId} label={name} /> : <>
              {edit?.id === message.id ? <form className="mgr-composer mgr-edit" onSubmit={event => { event.preventDefault(); void saveEdit(message) }}>
                <WorkflowMentionInput id="mgr-edit-input" label={t('编辑消息', 'Edit message')} autoFocus maxLength={65536}
                  workspacePath={message.workspacePath ?? ''}
                  workflows={workspaceKey(message.workspacePath) === workspaceKey(workspacePath) ? props.workflows : undefined}
                  workflowId={edit.workflowId === undefined ? message.workflowId : edit.workflowId ?? undefined}
                  onWorkflow={next => setEdit(current => current && { ...current, workflowId: next ?? null, requestId: crypto.randomUUID() })}
                  value={edit.text} onChange={text => setEdit(current => current && { ...current, text, requestId: crypto.randomUUID() })}
                  disabled={sending} locked={sending} onEscape={() => setEdit(null)} />
                {editError && <div className="mgr-error" role="alert">{editError}</div>}
                <div className="mgr-edit-actions">
                  <button type="button" className="btn" disabled={sending} onClick={() => setEdit(null)}>{t('取消', 'Cancel')}</button>
                  <button className="mgr-send" disabled={sending || !edit.text.trim() || !hasManagerAgent}>{t('保存并重新发送', 'Save and resend')}</button>
                </div>
              </form> : <div className="mgr-user-row">
                <button type="button" className="icon-btn mgr-edit-trigger" title={t('编辑消息', 'Edit message')} aria-label={t('编辑消息', 'Edit message')}
                  disabled={sending || !!resuming} onClick={() => { setEditError(''); setEdit({ id: message.id, text: message.text, requestId: crypto.randomUUID() }) }}>
                  <FilePenLine size={15} aria-hidden="true" />
                </button>
                {message.text ? <p>{message.text}</p> : <ChatAttachments chatId={id} items={message.attachments} />}
              </div>}
              {(message.text || edit?.id === message.id) && <ChatAttachments chatId={id} items={message.attachments} />}
            </>}
          </article>)}
          {!scheduled && !workspacePath && !needsFirstRead && props.providerReminder && <article className="mgr-message mgr-assistant">
            <div className="mgr-author"><ChatAvatar role="assistant" name={name} />{name}</div>
            <AgentTranscript output={props.providerReminder} label={name} />
          </article>}
          {pending && !activeAssistantId && <p className="mgr-note" role="status">{name}{t(' 正在思考…', ' is thinking…')}</p>}
        </div>
        {chat?.status === 'error' && <div className="mgr-inner mgr-error" role="alert"><span>{chat.error || t('处理失败。', 'Request failed.')}</span>{lastUser && <button disabled={sending || !hasManagerAgent} onClick={() => void send('继续', lastUser, [], true)}>{t('重试', 'Retry')}</button>}</div>}
        {readError && <div className="mgr-inner mgr-error" role="alert"><span>{readError}</span><button onClick={() => { setReadError(''); if (!pending && !needsRead && chat) accept(chat); else setRetryRead(n => n + 1) }}>{t('重新加载', 'Reload')}</button></div>}
        </div>
      </div>
      {showJump && <button type="button" className="mgr-jump" aria-label={t('回到最新消息', 'Jump to latest message')} title={t('回到最新消息', 'Jump to latest message')}
        onClick={jumpToLatest}>
        <ArrowDown size={16} />
      </button>}
      </div>
      {computerUse && <div className="mgr-computer-use" role="status">
        <Monitor size={15} aria-hidden="true" />
        <span>{t('正在操作本机窗口', 'Operating a local window')}</span>
        <button type="button" className="btn compact" disabled={sending || !!resuming} onClick={() => void control(computerRun)}>{t('停止', 'Stop')}</button>
      </div>}
      <form className="mgr-inner mgr-compose-area" onSubmit={e => { e.preventDefault(); void send(draft) }}>
        {sendError && <div className="mgr-error" role="alert"><span>{sendError}</span>{attempt.current && <button type="button" disabled={sending || !hasManagerAgent} onClick={() => { const last = attempt.current; if (last) void send(last.text, last, last.attachments ?? [], last.fromHistory) }}>{t('重试发送', 'Retry sending')}</button>}</div>}
        {dockRun && <WorkflowQueue runs={dockRuns} run={dockRun}
          selectedNodeId={split ? pane?.subagentId : undefined} onOpen={openQueue} onSelectRun={runId => {
            setDockChoice({ runId, latestId })
            setPane(null)
          }} />}
        <div className="mgr-composer" onDragOver={e => { if (e.dataTransfer.types.includes('Files')) e.preventDefault() }}
          onDrop={e => {
            if (!e.dataTransfer.types.includes('Files')) return
            e.preventDefault()
            void addFiles([...e.dataTransfer.items].filter(item => item.kind === 'file'))
          }}>
          <ChatAttachments chatId={id} items={attachments} remove={sending || resuming || readingFiles ? undefined : index => updateAttachmentDraft(id, { items: attachments.filter((_, i) => i !== index), reading: false }, !!attempt.current)} />
          <WorkflowMentionInput id="mgr-input" workspacePath={chat?.workspacePath ?? workspacePath} workflows={props.workflows} workflowId={workflowId}
            onWorkflow={next => {
              const choice = next ?? minimalWorkflowChoice
              setWorkflowChoice(choice)
              write('workflow.' + id, choice)
            }}
            value={draft} onChange={changeDraft} onFiles={files => void addFiles(files)}
            disabled={needsFirstRead || !!resuming} locked={!!(sending || resuming || pending || paused || needsFirstRead)}
            placeholder={paused && selected && chat?.paused?.runIds.length ? t(`给 ${name} 留言，点击继续恢复工作流…`, `Leave ${name} a message, then resume the workflow…`) : paused ? t('输入补充指令，发送后继续…', 'Add instructions and send to resume…') : executing ? t('追问或补充要求…', 'Ask a follow-up or add details…') : lastMessage?.kind === 'question' ? t(`回答 ${name} 的问题…`, `Answer ${name}’s question…`) : selected ? t(`告诉 ${name} 要用「${selected.name}」完成什么…`, `Tell ${name} what to do with “${selected.name}”…`) : t(`给 ${name} 发消息，@ 选择工作流，/ 选择技能…`, `Message ${name}, use @ for workflows or / for skills…`)} />
          <div className="mgr-compose-tools">
            <input ref={filePicker} type="file" hidden multiple aria-label={t('选择附件', 'Choose attachments')}
              onChange={e => { void addFiles([...(e.target.files ?? [])]); e.target.value = '' }} />
            <button type="button" aria-label={t('添加附件', 'Add attachments')} title={t('添加附件', 'Add attachments')} className="mgr-attach" disabled={sending || readingFiles || !!resuming || needsFirstRead} onClick={() => filePicker.current?.click()}><Plus size={18} /></button>
            <ManagerModelPicker name={name} catalog={models.catalog} choice={modelChoice} change={changeModel} disabled={!models.ready || sending || !!resuming || needsFirstRead} />
            {models.catalog?.agent && modelChoice && tokenRate > 0 && <span className="mgr-token-rate" title={t('实时输出速度（估算）', 'Live output speed (estimated)')}>
              {tokenRate} tok/s
            </span>}
            {projectFlows.length > 0 && <div className="mgr-project-flows" role="group" aria-label={t('项目工作流', 'Project workflows')}>
              {projectFlows.map(flow => <button className="mgr-attach" type="button" key={flow.id} title={flow.name}
                aria-label={t(`打开工作流 ${flow.name}`, `Open workflow ${flow.name}`)} onClick={() => props.onOpenWorkflow(flow.id)}>
                <FlowIcon size={16} aria-hidden="true" />
              </button>)}
            </div>}
            {readingFiles && <span role="status">{t('正在读取附件…', 'Reading attachments…')}</span>}
            {models.ready && !modelChoice?.agent && modelChoice && <span className="mgr-agent-warning">{t('尚未配置 Agent', 'No agent configured')}</span>}
            <div className="mgr-compose-actions">
              {controlButton}{(!controlButton || draft.trim() || attachments.length > 0) && <button className="mgr-send" aria-label={t('发送消息', 'Send message')} title={t('发送消息', 'Send message')} disabled={(!draft.trim() && !attachments.length) || readingFiles || sending || !!resuming || needsFirstRead || !hasManagerAgent || missingWorkflow}><ArrowUp size={17} /></button>}
            </div>
          </div>
        </div>
      </form>
    </div>
      <aside ref={paneElement} id="mgr-workflow-pane" className="mgr-specialists" aria-label={t('subagent 执行过程', 'Subagent execution')} inert={!split}>
        {pane && <header className="mgr-pane-heading">
            <button ref={closeButton} type="button" className="icon-btn" aria-label={t('收起工作流', 'Collapse workflow')} title={t('收起工作流', 'Collapse workflow')} onClick={closePane}><X size={16} /></button>
            <strong>{paneRun?.workflowName}</strong>
            {paneRun && <div className="mgr-links">
              {individual && unfinished.length > 1 && (isActiveRun(paneRun) || paneRun.status === 'paused') &&
                <button type="button" disabled={sending || !!resuming} onClick={() => void control(paneRun)}>{paneRun.status === 'paused' ? t('继续本次运行', 'Resume this run') : t('暂停本次运行', 'Pause this run')}</button>}
              {props.workflows.some(flow => flow.id === paneRun.workflowId) && <button type="button" onClick={() => props.onOpenWorkflow(paneRun.workflowId)}>{t('打开工作流 ', 'Open workflow ')}<ArrowUpRight size={13} /></button>}
            </div>}
          </header>}
        {paneRun && <div className="mgr-specialist-feed" ref={nodeFeed}>
            <div ref={nodeContent} key={paneRun.id}><WorkflowNodes run={paneRun} onAnswer={props.onAnswer} /></div>
          </div>}
      </aside>
      <ManagerPreview chat={chat} runs={linkedRuns} history={chatHistory} terminal={summary && <TerminalPanel chat={id} />} />
  </SubagentView></MediaScope></FileWorkspace.Provider>
}

function ChatHistory({ summaries, selected, onSelect, onDelete }: {
  summaries: ManagerSummary[]; selected: string; onSelect: (id: string) => void; onDelete: (id: string) => Promise<void>
}) {
  const panel = usePanelExpansion('history')
  const [menu, setMenu] = useState<{ x: number; y: number; item: ManagerSummary } | null>(null)
  const [error, setError] = useState('')
  return <WorkspacePanel className="mgr-chat-history" label={t('对话记录', 'Chat history')} icon={History} {...panel}>
    {summaries.length ? <div className="mgr-chat-list">
      {summaries.map(item => <button key={item.id} type="button" value={item.id} title={item.title}
        onKeyDown={event => {
          if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return
          event.preventDefault()
          const rect = event.currentTarget.getBoundingClientRect()
          setError('')
          setMenu({ x: rect.left, y: rect.bottom, item })
        }} onContextMenu={event => {
          event.preventDefault()
          setError('')
          setMenu({ x: event.clientX, y: event.clientY, item })
        }} aria-current={selected === item.id} onClick={() => onSelect(item.id)}>
        {item.unreadReplyId && <span className="im-unread-badge" aria-label={t('未读', 'Unread')}>1</span>}{item.title}</button>)}
    </div> : <p className="mgr-note">{t('暂无对话记录', 'No chat history yet')}</p>}
    {menu && <WorkspaceMenu x={menu.x} y={menu.y} label={t('对话操作', 'Chat actions')} onClose={() => setMenu(null)} items={[
      { label: t('删除对话', 'Delete chat'), action: async () => {
        if (!window.confirm(t(`删除对话「${menu.item.title}」？`, `Delete “${menu.item.title}”?`))) return
        try { await onDelete(menu.item.id) }
        catch (cause) { setError(cause instanceof Error ? cause.message : t('删除失败', 'Could not delete chat')) }
      } },
    ]} />}
    {error && <p className="mgr-error" role="alert">{error}</p>}
  </WorkspacePanel>
}

type WorkspaceViewProps = ManagerProps & {
  onDelete: (id: string) => Promise<void>
  history: WorkspaceHistory
  summaries: ManagerSummary[]
  onSummary: (summary: Omit<ManagerSummary, 'workflowRunning'>) => void
}
function WorkspaceView({ history, summaries, onSummary, onDelete, ...props }: WorkspaceViewProps) {
  const scope = workspaceKey(history.current)
  const [panelState, setPanelState] = useState<{ id: string; open: boolean; animate: boolean }>()
  const updatePanel = useCallback((id: string, open: boolean, animate: boolean) => {
    setPanelState(current => current?.id === id && current.open === open && current.animate === animate
      ? current : { id, open, animate })
  }, [])
  const [id, setId] = useState(() => {
    let reserved = read('new.' + scope)
    if (reserved && summaries.some(item => item.id === reserved)) { write('new.' + scope, ''); reserved = '' }
    const selected = read('selected.' + scope)
    if (reserved && selected === reserved) return reserved
    const remembered = [selected, getPreference(storagePrefix + 'selected.' + scope)]
    const saved = remembered.find(candidate => summaries.some(item => item.id === candidate))
    return saved || summaries[0]?.id || reserved || reserveDraft(scope)
  })
  const summary = summaries.find(item => item.id === id)
  const isSaved = !!summary
  useEffect(() => {
    write('selected.' + scope, id)
    if (isSaved && getPreference(storagePrefix + 'selected.' + scope) !== id)
      void setPreference(storagePrefix + 'selected.' + scope, id).catch(console.error)
  }, [id, scope, isSaved])
  const lastSaved = useRef(isSaved ? id : '')
  useLayoutEffect(() => {
    if (!isSaved && lastSaved.current === id) setId(summaries[0]?.id ?? reserveDraft(scope))
    lastSaved.current = isSaved ? id : ''
  }, [id, isSaved, scope, summaries])
  const chatHistory = <ChatHistory onDelete={onDelete} summaries={summaries} selected={id} onSelect={setId} />
  function newChat() {
    setId(reserveDraft(scope))
    requestAnimationFrame(() => document.getElementById('mgr-input')?.focus())
  }
  const navigationGeneration = useRef(0)
  useLayoutEffect(() => {
    navigationGeneration.current++
    return () => { navigationGeneration.current++ }
  }, [id])
  const selectChat = useCallback(async (target: string | ManagerChat) => {
    const generation = ++navigationGeneration.current
    try {
      const next = typeof target === 'string' ? await api<ManagerChat>('/manager/chats/' + target) : target
      if (generation !== navigationGeneration.current) return
      conversationSnapshots.set(next.id, next)
      onSummary({ id: next.id, title: next.title, preview: latestMessagePreview(next.messages), updatedAt: next.updatedAt, status: next.status, workspacePath: next.workspacePath, projectOrigin: next.projectOrigin })
      setId(next.id)
    } catch (error) {
      if (generation === navigationGeneration.current) throw error
    }
  }, [onSummary])
  const panelOpen = panelState?.id === id ? panelState.open : !!getPreference(storagePrefix + 'pane.' + id)
  const panelAnimate = panelState?.id === id && panelState.animate
  return <PanelWorkspace.Provider value={scope}><div className={'mgr-body' + (panelOpen ? ' mgr-split' : '') + (panelAnimate ? '' : ' mgr-pane-static')}>
      <Conversation onPanelWork={updatePanel} key={id} id={id} summary={summary} workspacePath={scope === scheduleScope ? summary?.workspacePath ?? '' : history.current}
        onSummary={onSummary} onSelectChat={selectChat} onNewChat={newChat} chatHistory={chatHistory}
        {...props} />
    </div></PanelWorkspace.Provider>
}

export default function ManagerPage({ history, summaries, setSummaries, onAgentDetail, ...props }: Omit<ManagerProps, 'onRead'> & {
  onAgentDetail: (path: string) => void
  history: WorkspaceHistory; summaries: ManagerSummary[] | null
  setSummaries: React.Dispatch<React.SetStateAction<ManagerSummary[] | null>>
}) {
  const [error, setError] = useState('')
  const [retry, setRetry] = useState(0)
  // Local changes made while a list request is in flight take precedence for those chats only.
  const pendingListChanges = useRef<Set<string>>(new Set())
  async function deleteChat(id: string) {
    await api(`/manager/chats/${id}`, 'DELETE')
    pendingListChanges.current.add(id)
    conversationSnapshots.delete(id)
    acknowledged.current.delete(id)
    saveAttempt(id, null)
    attachmentDrafts.delete(id)
    write('draft.' + id, '')
    write('workflow.' + id, '')
    setSummaries(items => items?.filter(item => item.id !== id) ?? null)
  }
  const acknowledged = useRef(new Map<string, string>())
  const markRead = useCallback(async (id: string, replyId: string) => {
    const { read } = await api<{ read: boolean }>(`/manager/chats/${id}/read`, 'PUT', { replyId })
    if (!read) return
    acknowledged.current.set(id, replyId)
    setSummaries(items => items?.map(item => item.id === id && item.unreadReplyId === replyId
      ? { ...item, unreadReplyId: undefined } : item) ?? null)
  }, [setSummaries])
  useEffect(() => {
    let active = true
    setError('')
    let timer: ReturnType<typeof setTimeout>
    const load = async () => {
      const changes = pendingListChanges.current = new Set<string>()
      try {
        const items = await api<ManagerSummary[]>('/manager/chats')
        if (!active) return
        setError('')
        setSummaries(current => items.filter(item => !changes.has(item.id)).map(item => {
          const newer = current?.find(previous => previous.id === item.id && previous.updatedAt > item.updatedAt)
          if (newer) return newer
          return item.unreadReplyId && acknowledged.current.get(item.id) === item.unreadReplyId
            ? { ...item, unreadReplyId: undefined } : item
        }).concat(current?.filter(item => changes.has(item.id)) ?? []).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)))
      } catch (cause) {
        if (active) setError(cause instanceof Error ? cause.message : t('无法读取对话', 'Could not load chats'))
      } finally {
        if (active) timer = setTimeout(load, 1500)
      }
    }
    load()
    return () => { active = false; clearTimeout(timer) }
  }, [retry])
  const updateSummary = useCallback((summary: Omit<ManagerSummary, 'workflowRunning'>) => {
    pendingListChanges.current.add(summary.id)
    const key = 'new.' + workspaceKey(chatScope(summary))
    if (read(key) === summary.id) write(key, '')
    setSummaries(items => {
      const previous = items?.find(item => item.id === summary.id)
      return [{ ...summary, unreadReplyId: previous?.unreadReplyId, workflowRunning: previous?.workflowRunning ?? false }, ...(items ?? []).filter(item => item.id !== summary.id)]
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    })
  }, [])
  return <AgentDetailAction.Provider value={onAgentDetail}><section className="mgr-page">
    {error && <div className="mgr-error" role="alert"><span>{error}</span><button onClick={() => setRetry(n => n + 1)}>{t('重新加载', 'Reload')}</button></div>}
    {summaries ? <WorkspaceView onDelete={deleteChat} key={history.current} history={history} summaries={workspaceChats(summaries, history.current)} onSummary={updateSummary} onRead={markRead} {...props} /> : <>
      {!error && <p className="mgr-note">{t('正在读取对话…', 'Loading chat…')}</p>}
    </>}
  </section></AgentDetailAction.Provider>
}
