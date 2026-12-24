import { Type } from 'typebox'
import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import type { Agent, AgentTool, AgentMessage } from '@earendil-works/pi-agent-core'
import { type Message } from '@earendil-works/pi-ai/compat'
import type { ManagerChoice } from '../shared/manager-models'

import { markInternalMessage } from './message-source'
import type { Runner } from './runner'
import type { SubagentHistory } from './model-history'
import type { AttachmentBlock } from './chat-attachments'

export function userPrompt(text: string, blocks: AttachmentBlock[]): AgentMessage {
  return { role: 'user', content: blocks.length ? [{ type: 'text', text }, ...blocks] : text, timestamp: Date.now() }
}

export class Inbox {
  private agent?: Agent
  private waiting: AgentMessage[] = []
  private receipts = new Map<AgentMessage, (received: boolean) => void>()
  private workflowInstructions = new Set<AgentMessage>()
  private withdrawn?: WeakSet<AgentMessage>
  private reports = new Set<Promise<void>>()
  private reportRecipients = new WeakMap<AgentMessage, string>()
  private unreadReports = new Set<AgentMessage>()
  private wake?: () => void
  private reportFailure?: { error: unknown }
  private promptGeneration = 0
  private activePromptGeneration?: number

  reviewingReport = false
  failureReply?: string
  publishReport() { this.onReport?.() }

  constructor(private onReport?: () => void, private onReplyFailure?: () => string | undefined | void) {}

  private teamMail: AgentMessage[] = []

  private mailTurn?: AbortSignal
  private arrival = 0
  private order = new WeakMap<AgentMessage, number>()

  // A child may still be preparing its model when its address becomes visible.
  async runTeamTurn<T>(signal: AbortSignal, run: () => Promise<T>) {
    signal.throwIfAborted()
    this.mailTurn = signal
    try { return await run() } finally {
      this.mailTurn = undefined
      this.teamMail.length = 0 // Initialization may have failed before prompt attached.
    }
  }

  // Mail rides the next ordinary model request; unlike steer/followUp it never schedules one.
  postTeamMessage(text: string, recipient: string) {
    if (!this.mailTurn || this.mailTurn.aborted) return false
    const message = markInternalMessage(userPrompt(text, []))
    this.reportRecipients.set(message, recipient)
    this.order.set(message, ++this.arrival)
    this.teamMail.push(message)
    return true
  }

  // Pi has already polled its steering/follow-up queue by transformContext.
  // Merge the trailing inbox deliveries by arrival, never splitting tool batches.
  private insertMail(messages: AgentMessage[], batch: AgentMessage[]) {
    let start = messages.length
    while (start && this.order.has(messages[start - 1])) start--
    let next = 0
    for (const message of messages.splice(start)) {
      while (next < batch.length && this.order.get(batch[next])! < this.order.get(message)!) messages.push(batch[next++])
      messages.push(message)
    }
    while (next < batch.length) messages.push(batch[next++])
  }

  // Called only at a model request boundary (after all tool results). Pi keeps
  // a loop-local transcript and a separate retained one for future turns.
  deliverTeamMail(messages: AgentMessage[]) {
    if (this.agent && this.teamMail.length) {
      const batch = this.teamMail.splice(0)
      for (const message of batch) this.unreadReports.delete(message)
      this.insertMail(messages, batch)
      if (messages !== this.agent.state.messages) this.insertMail(this.agent.state.messages, batch)
    }
    return messages
  }

  trackReport(report: Promise<string>, signal: AbortSignal, recipient: string) {
    const generation = this.activePromptGeneration
    const pending = report.then(text => {
      if (signal.aborted || !this.agent) return
      const message = markInternalMessage(userPrompt(text, []))
      this.reportRecipients.set(message, recipient)
      this.order.set(message, ++this.arrival)
      this.teamMail.push(message)
      this.unreadReports.add(message)
    }).catch(error => {
      // A report may reject after prompt() has already exited. Do not let a
      // late failure poison a later prompt that reuses this Inbox.
      if (generation !== undefined && generation === this.activePromptGeneration) this.reportFailure = { error }
    }).finally(() => {
      this.reports.delete(pending)
      this.wake?.()
    })
    this.reports.add(pending)
  }

  forRecipient(messages: Message[], recipient: string): Message[] {
    return messages.map(message => {
      const owner = this.reportRecipients.get(message)
      if (!owner || owner === recipient) return message
      return markInternalMessage({ role: 'user' as const, content: '后台任务已结束。切回派工时的模型和账号可查看报告。', timestamp: message.timestamp })
    })
  }

  async settleReports() {
    await Promise.allSettled(this.reports)
  }

  hasPendingSteering() {
    return [...this.receipts.keys()].some(message => !this.reportRecipients.has(message))
  }

  hasPendingWorkflowInstruction() { return this.workflowInstructions.size > 0 }

  filterWithdrawn(messages: AgentMessage[]) {
    const withdrawn = this.withdrawn
    return withdrawn ? messages.filter(message => !withdrawn.has(message)) : messages
  }

  send(text: string, receipt?: (received: boolean) => void, blocks: AttachmentBlock[] = [], signal?: AbortSignal, workflowInstruction = false) {
    signal?.throwIfAborted()
    const message = userPrompt(text, blocks)
    this.order.set(message, ++this.arrival)
    if (workflowInstruction) this.workflowInstructions.add(message)
    const withdraw = () => {
      this.workflowInstructions.delete(message)
      this.waiting = this.waiting.filter(item => item !== message)
      ;(this.withdrawn ??= new WeakSet()).add(message)
      this.receipts.delete(message)
      receipt?.(false)
    }
    if (receipt) this.receipts.set(message, received => {
      this.workflowInstructions.delete(message)
      signal?.removeEventListener('abort', withdraw)
      receipt(received)
    })
    signal?.addEventListener('abort', withdraw, { once: true })
    if (this.agent && !workflowInstruction) this.agent.steer(message)
    else this.waiting.push(message)
    this.wake?.()
  }

  async prompt(agent: Agent, prompt: string, signal: AbortSignal, blocks: AttachmentBlock[] = []) {
    const generation = ++this.promptGeneration
    this.activePromptGeneration = generation
    // Keep workflow deliveries retractable while a model request or tool batch is in flight.
    const flush = () => { for (const message of this.waiting.splice(0)) agent.steer(message) }
    const unsubscribe = agent.subscribe(event => {
      if (event.type === 'turn_end') flush()
      if (event.type !== 'message_end') return
      if (event.message.role === 'user' && !this.reportRecipients.has(event.message)) {
        this.reviewingReport = false
        this.failureReply = undefined
      }
      const receipt = this.receipts.get(event.message)
      if (receipt) {
        this.receipts.delete(event.message)
        receipt(true)
      }
    })
    this.mailTurn = signal
    this.agent = agent
    try {
      flush()
      await agent.prompt(userPrompt(prompt, blocks))
      // A send can race Pi's last queue poll. Continue on the original transcript.
      let lastFailure: AgentMessage | undefined
      while (this.waiting.length || agent.hasQueuedMessages() || this.reports.size || this.unreadReports.size) {
        signal.throwIfAborted()
        flush()
        if (agent.state.errorMessage) {
          if (!this.onReplyFailure || (!this.reports.size && !this.unreadReports.size)) break
          const failure = agent.state.messages.at(-1)
          if (failure !== lastFailure && !this.reviewingReport) this.failureReply = this.onReplyFailure() || undefined
          lastFailure = failure
        }
        // Results are already in the mailbox. If no ordinary request consumed
        // them, resume the idle parent as soon as a final is available.
        if (!agent.hasQueuedMessages() && this.unreadReports.size) {
          const last = [...this.unreadReports].at(-1)!
          this.teamMail.splice(this.teamMail.indexOf(last), 1)
          this.unreadReports.delete(last)
          this.reviewingReport = !!this.onReport
          agent.followUp(last)
        }
        if (agent.hasQueuedMessages()) await agent.continue()
        else {
          // An idle model costs nothing. Either a user message or a child report resumes it.
          const wake = () => this.wake?.()
          signal.addEventListener('abort', wake, { once: true })
          await new Promise<void>(resolve => { this.wake = resolve })
          signal.removeEventListener('abort', wake)
          this.wake = undefined
        }
      }
      const failure = this.reportFailure
      this.reportFailure = undefined
      if (failure) throw failure.error
    } finally {
      // A failed report must not poison a later prompt that reuses this Inbox.
      this.reportFailure = undefined
      if (this.activePromptGeneration === generation) this.activePromptGeneration = undefined
      this.mailTurn = undefined
      if (this.teamMail.length) this.insertMail(agent.state.messages, this.teamMail.splice(0))
      this.unreadReports.clear()
      this.agent = undefined
      unsubscribe()
    }
  }

  takeWaiting() { return this.waiting.splice(0) }

  close() {
    for (const receipt of this.receipts.values()) receipt(false)
    this.receipts.clear()
  }
}

// Calibrate per model recipient from completed Pi messages. Only counts are
// kept, never streamed reasoning or tool arguments. Start with the context
// panel's UTF-8 estimate until we have three usage reports.
const outputRatios = new Map<string, { bytes: number; tokens: number; replies: number }>()
const rateWindowMs = 3000

export class OutputRate {
  private samples: { at: number; bytes: number }[] = []
  private started = 0
  private totalBytes = 0
  private tokensPerByte = 0.25

  add(recipient: string, delta: string) {
    if (!delta) return
    if (!this.totalBytes) {
      const ratio = outputRatios.get(recipient)
      this.tokensPerByte = ratio && ratio.replies >= 3 ? ratio.tokens / ratio.bytes : 0.25
    }
    const bytes = Buffer.byteLength(delta)
    this.totalBytes += bytes
    const now = performance.now()
    const last = this.samples.at(-1)
    if (!last || now - last.at >= rateWindowMs) this.started = now
    if (last && now - last.at < 100) last.bytes += bytes
    else {
      this.samples.push({ at: now, bytes })
      while (now - this.samples[0].at >= rateWindowMs) this.samples.shift()
    }
  }

  tokensPerSecond() {
    const now = performance.now()
    const last = this.samples.at(-1)
    if (!last || last.at - this.started < 100 || now - last.at >= rateWindowMs) return
    const bytes = this.samples.reduce((sum, sample) => now - sample.at < rateWindowMs ? sum + sample.bytes : sum, 0)
    const seconds = Math.min(rateWindowMs, Math.max(500, now - this.started)) / 1000
    const speed = bytes * this.tokensPerByte / seconds
    if (speed <= 10000) return Math.round(speed * 10) / 10
  }

  finish(recipient: string, output: number) {
    const bytes = this.totalBytes
    this.samples.length = 0
    this.totalBytes = 0
    // Hidden reasoning may be billed without ever appearing in the stream.
    if (!recipient || !(output > 0 && output <= bytes)) return
    const ratio = outputRatios.get(recipient) ?? { bytes: 0, tokens: 0, replies: 0 }
    ratio.bytes += bytes
    ratio.tokens += output
    ratio.replies++
    outputRatios.delete(recipient)
    outputRatios.set(recipient, ratio)
    if (outputRatios.size > 256) outputRatios.delete(outputRatios.keys().next().value!)
  }
}

export interface LiveManager {
  redactHandoff?: (text: string) => string
  outputRate?: OutputRate
  chatId?: string
  desktopRequest?: { readonly text: string }
  choice?: ManagerChoice
  onContext?: (snapshot: import('../shared/context-window').ContextSnapshot, newRequest: boolean, subagentId?: string) => void
  reportHistory?: SubagentHistory
  onChoiceChanged?: (choice: ManagerChoice) => void
  inbox?: Inbox
  notificationRunIds?: string[]
  coordination?: { runner: Runner; messageId: () => string }
}

// Both the model picker and an incoming steering message can set the next
// model. Notify an in-flight, recipient-bound approval before accepting either.
export function updateLiveChoice(live: LiveManager, choice: ManagerChoice) {
  live.onChoiceChanged?.(choice)
  live.choice = choice
}
export const liveManager = new AsyncLocalStorage<LiveManager>()
interface Child { runId: string; subagentId: string; name: string; inbox: Inbox; signal: AbortSignal }
const children = new Map<string, Child>()

export function registerChild(runId: string, subagentId: string, name: string, signal: AbortSignal, inbox = new Inbox()) {
  // Resumed subagents and later loop iterations must never inherit an old address.
  const address = randomUUID()
  children.set(address, { runId, subagentId, name, inbox, signal })
  function close() {
    children.delete(address)
    inbox.close()
    signal.removeEventListener('abort', close)
  }
  signal.addEventListener('abort', close, { once: true })
  return { inbox, close }
}

export function notificationTools(runIds: readonly string[] = [], log?: (text: string) => void, sender?: Inbox): AgentTool[] {
  const allowedRuns = new Set(runIds)
  const targets = [...children].filter(([, child]) => child.inbox !== sender && allowedRuns.has(child.runId) && !child.signal.aborted)
  if (!targets.length) return []
  const schema = Type.Object({ agent_id: Type.String(), message: Type.String({ minLength: 1, maxLength: 65536 }) })
  const tool: AgentTool<typeof schema> = {
    name: 'send_message', label: '通知执行中的 subagent', parameters: schema,
    description: '根据用户补充要求，仅向受影响的 subagent 发送必要指令。返回 subagent 会话的接收结果。可选目标 ' + JSON.stringify(targets.map(([address, { runId, name, subagentId }]) => ({ agent_id: address, runId, name, subagentId }))),
    async execute(_id, { agent_id: address, message: instruction }, signal) {
      signal?.throwIfAborted()
      const child = children.get(address)
      if (!child || child.signal.aborted || !targets.some(([id]) => id === address)) {
        log?.('通知未投递：目标已结束或无效')
        throw new Error('未投递，目标已结束或无效。')
      }
      log?.(`正在向「${child.name}」投递指令`)
      const received = await new Promise<boolean>(resolve => child.inbox.send(instruction, resolve))
      signal?.throwIfAborted()
      if (!received) {
        log?.(`通知未投递：「${child.name}」已结束`)
        throw new Error('目标在接收指令前已结束。')
      }
      const receipt = `「${child.name}」已收到指令`
      log?.(receipt)
      return { content: [{ type: 'text', text: receipt }], details: { agent_id: address, runId: child.runId, subagentId: child.subagentId } }
    },
  }
  return [tool]
}

export function workflowNotificationTools(runIds: readonly string[], runner: Runner, messageId: () => string, log?: (text: string) => void): AgentTool[] {
  if (!runIds.length) return []
  const targets = () => runner.notificationTargets(runIds).map(({ address, ...info }) => ({ agent_id: address, ...info }))
  const schema = Type.Object({
    agent_id: Type.Optional(Type.String()), message: Type.Optional(Type.String({ minLength: 1, maxLength: 65536 })),
  })
  const tool: AgentTool<typeof schema> = {
    name: 'send_message', label: '给 subagent 带话', parameters: schema,
    description: '空参数列出当前可转达的 subagent。按运行和别名确定唯一目标，用 agent_id 和 message 转达原意。按回执说明已收到或已留言。可选目标 ' + JSON.stringify(targets()),
    async execute(_id, { agent_id: address, message: instruction }, signal) {
      signal?.throwIfAborted()
      if (address === undefined && instruction === undefined)
        return { content: [{ type: 'text', text: JSON.stringify(targets()) }], details: {} }
      if (!address || !instruction?.trim()) throw new Error('请同时填写目标地址和转达内容。')
      const { target, receipt } = await runner.notify(runIds, address, instruction, messageId(), signal)
      log?.(receipt)
      return { content: [{ type: 'text', text: receipt }], details: { agent_id: address, runId: target.runId, subagentId: target.subagentId, name: target.name, status: target.status } }
    },
  }
  return [tool]
}
