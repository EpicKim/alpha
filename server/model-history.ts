import type { Api, AssistantMessage, Context, Message, Model, ToolResultMessage } from '@earendil-works/pi-ai/compat'
import { createHash } from 'node:crypto'
import { workspaceAgentName } from '../shared/workspace'
import { rootAgentAddress } from './team-context'
import { markInternalMessage } from './message-source'
import { subagentReport } from './subagents'
import type { ManagerChat, ManagerMessage } from '../shared/manager'
import { attachmentBlocks, recentAttachments } from './chat-attachments'
import type { Store } from './store'

function historyBudget(model: Model<Api>, context: Context) {
  const activeBytes = Buffer.byteLength(JSON.stringify(context, (_key, value) =>
    value?.type === 'image' ? { image: true } : value)) +
    context.messages.reduce((count, item) => count + (Array.isArray(item.content)
      ? item.content.filter(block => block.type === 'image').length : 0), 0) * 4000
  // streamSimple caps its default output allowance at 32,000 tokens.
  const outputBudget = Math.min(32000, model.maxTokens)
  // Estimate four UTF-8 bytes per token; Chinese text costs more than the same number of ASCII characters.
  // Active and stored images use a fixed allowance instead of their base64 length.
  return Math.min(128000, (model.contextWindow - outputBudget) * 4 - activeBytes)
}

type HistoricalReport = { owner: string; message: Message }

// Reports already belong to their persisted chat messages. Bind replay to the workspace and model
// recipient at dispatch, including its provider account. Older records can use a saved spawn receipt.
export function subagentHistory(store: Store, chat: ManagerChat, workspace: string) {
  const root = rootAgentAddress(workspaceAgentName(chat.workspacePath))
  const reports = chat.messages.flatMap(message => message.subagents ?? [])
    // Unaddressed records predate nested agents. Addressed reports belong only to their immediate parent.
    .filter(report => report.agentAddress === undefined || report.agentAddress.slice(0, report.agentAddress.lastIndexOf('/')) === root)
    .filter(report => report.status === 'succeeded' || report.status === 'failed')
    .sort((a, b) => (b.finishedAt ?? b.startedAt).localeCompare(a.finishedAt ?? a.startedAt))
  const owners = new Map(chat.messages.flatMap(message => (message.subagents ?? []).map(report => [report, message.id] as const)))
  const legacy = new Map<string, Set<string>>()
  function scope(recipient: string) {
    return createHash('sha256').update(JSON.stringify([workspace, recipient])).digest('hex')
  }
  return {
    scope,
    replay(recipient: string, model: Model<Api>, context: Context): HistoricalReport[] {
      if (!reports.length) return []
      const expected = scope(recipient)
      let remaining = historyBudget(model, context)
      const messages: HistoricalReport[] = []
      for (const report of reports) {
        if (report.historyScope) {
          if (report.historyScope !== expected) continue
        } else {
          if (!legacy.has(recipient)) legacy.set(recipient, store.subagentReceipts(chat.id, workspace, recipient))
          if (!legacy.get(recipient)!.has(report.subagentId)) continue
        }
        const content = subagentReport(report)
        const cost = Buffer.byteLength(content) + 96
        if (cost > remaining) {
          if (remaining >= 200) messages.push({ owner: owners.get(report)!, message: markInternalMessage({ role: 'user', content: '部分历史 subagent 工具报告超过本轮容量，已省略。', timestamp: 0 }) })
          break
        }
        messages.push({ owner: owners.get(report)!, message: markInternalMessage({ role: 'user', content, timestamp: Date.parse(report.finishedAt ?? report.startedAt) }) })
        remaining -= cost
      }
      return messages.reverse()
    },
  }
}

export type SubagentHistory = ReturnType<typeof subagentHistory>

// Native final messages are scoped separately from tool batches. They can only
// replace an identical public answer and are never replayed after compaction.
function answerText(message: AssistantMessage) {
  return message.content.filter(part => part.type === 'text').map(part => part.text).join('\n').trim()
}

export function normalModelHistory(store: Store, chat: string, cwd: string, previous: ManagerMessage[], userId: () => string,
  archivedUserIds: string[] = [], options?: { replyId: () => string; header?: string; workspacePath?: string; attachments?: ManagerMessage['attachments'] }) {
  // Recreate attachment blocks only while the same files are still in scope.
  const attachments = new Map<string, ReturnType<typeof attachmentBlocks>>()
  if (options?.attachments?.length) {
    // recentAttachments includes the current user in its six-turn window.
    // Re-uploaded content can have the same id on either side of a switch.
    const candidates = previous.filter(item => item.role === 'user').slice(-5)
    const users = candidates.slice(candidates.findLastIndex(item => item.workspacePath !== options.workspacePath) + 1)
    for (const [index, user] of users.entries()) {
      const refs = recentAttachments(users.slice(0, index + 1))?.filter(ref => options.attachments?.some(item => item.id === ref.id))
      if (refs?.length) attachments.set(user.id, attachmentBlocks(store, refs))
    }
  }
  return {
    header: options?.header,
    replay(recipient: string, model: Model<Api>, context: Context, reports: HistoricalReport[] = []) {
      const reportMessages = reports.map(report => report.message)
      const budget = historyBudget(model, context) - reportMessages.reduce((cost, message) => cost + Buffer.byteLength(JSON.stringify(message)) + 96, 0)
      if (budget <= 0) return reportMessages
      const archivedLabel = '早期轮次的工具记录，供本轮查证。'
      const notice = '部分历史工具记录超过本轮容量，已省略。答案涉及这些记录时，请重新查证。'
      const noticeCost = Buffer.byteLength(notice) + 96
      const ownerIds = [...archivedUserIds, ...previous.filter(item => item.role === 'user').map(item => item.id)]
      function select(remaining: number) {
        let first = previous.length
        while (first > 0) {
          const item = previous[first - 1]
          const blocks = attachments.get(item.id)
          const cost = Buffer.byteLength(item.text) + 96 + (blocks ? Buffer.byteLength(JSON.stringify(blocks)) : 0)
          if (cost > remaining) break
          remaining -= cost
          first--
        }
        const recent = previous.slice(first)
        const archived = [...archivedUserIds, ...previous.slice(0, first).filter(item => item.role === 'user').map(item => item.id)]
        const replay = store.modelSteps(chat, ownerIds, cwd, recipient, remaining - (archived.length ? Buffer.byteLength(archivedLabel) + 96 : 0))
        return { recent, archived, replay }
      }
      let selection = select(budget)
      let reservedNotice = false
      if (selection.replay.omitted && selection.replay.remaining < noticeCost) {
        if (budget < noticeCost) return reportMessages
        reservedNotice = true
        selection = select(budget - noticeCost)
      }
      const { recent, archived, replay } = selection
      const history: Message[] = []
      for (const id of archived) {
        const batches = replay.steps.get(id)
        if (!batches?.length) continue
        if (!history.length) history.push(markInternalMessage({ role: 'user', content: archivedLabel, timestamp: batches[0][0].timestamp }))
        for (const batch of batches) history.push(...batch)
      }
      // Reports from compacted or capacity-trimmed replies stay before the first
      // replayed user boundary, never inside a more recent user's fork window.
      const recentIds = new Set(recent.map(message => message.id))
      const byOwner = new Map<string, Message[]>()
      for (const { owner, message } of reports) {
        if (!recentIds.has(owner)) history.push(message)
        else {
          const group = byOwner.get(owner) ?? []
          group.push(message)
          byOwner.set(owner, group)
        }
      }
      const answers = store.modelSteps(chat, recent.filter(item => item.role === 'assistant').map(item => item.id),
        cwd, recipient, replay.remaining - (replay.omitted && !reservedNotice ? noticeCost : 0), 'answer').steps
      let streamedText = ''
      for (const message of recent) {
        const timestamp = Date.parse(message.createdAt) || 0
        if (message.role === 'user') {
          const blocks = attachments.get(message.id)
          history.push({ role: 'user', content: blocks ? [{ type: 'text', text: message.text }, ...blocks] : message.text, timestamp })
          streamedText = ''
          for (const batch of replay.steps.get(message.id) ?? []) {
            history.push(...batch)
            const assistant = batch[0]
            if (assistant.role === 'assistant')
              streamedText += assistant.content.filter(part => part.type === 'text').map(part => part.text).join('')
          }
        } else if (message.text) {
          const native = answers.get(message.id)?.at(-1)?.[0]
          if (native?.role === 'assistant' && answerText(native) === message.text) history.push(native)
          else if (message.text !== streamedText.trim()) history.push({ role: 'assistant', content: [{ type: 'text', text: message.text }],
            api: model.api, model: model.id, provider: model.provider, stopReason: 'stop', timestamp,
            usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } })
        }
        history.push(...byOwner.get(message.id) ?? [])
      }
      if (replay.omitted) {
        const first = history[0]
        history.splice(first?.role === 'user' ? 1 : 0, 0,
          markInternalMessage({ role: 'user', content: notice, timestamp: first?.timestamp ?? 0 }))
      }
      return history
    },
    record(recipient: string, message: AssistantMessage, results: ToolResultMessage[], redact: (value: string) => string) {
      const calls = message.content.filter(block => block.type === 'toolCall')
      const final = !calls.length
      if (final && (!options || !['stop', 'length'].includes(message.stopReason) || !answerText(message))) return
      if (calls.length !== results.length ||
          !calls.every(call => results.some(result => result.toolCallId === call.id && result.toolName === call.name))) return
      // The native desktop approval and view token are for the current turn only.
      if (results.some(result => result.toolName === 'computer_use')) return
      const content = message.content.filter(block => block.type !== 'thinking')
      const cleaned: Message[] = [{ ...message, content, diagnostics: undefined }, ...results.map(result => ({ ...result, details: undefined }))]
      const imageBlocks = new Set<object>(results.flatMap(result => result.content).filter(block => block.type === 'image'))
      let imageChars = 0
      let invalidSignature = false
      const body = JSON.stringify(cleaned, function (key, value) {
        if (typeof value !== 'string') return value
        if (key === 'data' && imageBlocks.has(this)) {
          imageChars += value.length
          return value
        }
        const clean = redact(value)
        if (clean !== value && (final || key.endsWith('Signature'))) invalidSignature = true
        return clean
      })
      // Pixel input consumes far fewer model tokens than its base64 representation.
      if (invalidSignature) return
      const imageCount = imageBlocks.size
      if (final) {
        // The public text has already been charged to the history budget.
        const cost = Buffer.byteLength(body) - Buffer.byteLength(answerText(message))
        store.saveModelStep(chat, options!.replyId(), cwd, recipient, cost, body, 'answer')
      } else store.saveModelStep(chat, userId(), cwd, recipient, body.length - imageChars + 4000 * imageCount, body)
    },
  }
}

export type NormalModelHistory = Omit<ReturnType<typeof normalModelHistory>, 'header'> & { header?: string }
