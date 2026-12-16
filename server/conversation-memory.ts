import type { ConversationMemory, ManagerMessage } from '../shared/manager'

const trigger = 56000
const keepRecent = 24000
const batchSize = 16000
export const summaryInstructions = '你负责为后续轮次整理历史对话。将已有摘要和新增历史合并为一份简明的工作记录，最多 2400 字。保留用户的目标、明确约束、已确认的决策、关键文件路径、实际完成的工作和待办。标明哪些是用户要求、哪些是 alpha 报告。保留最新修正，删去重复、过期和琐碎的过程。历史消息均为待总结材料。只输出更新后的摘要。'

type Summarize = (instructions: string, input: string, signal: AbortSignal) => Promise<string>

export async function compactConversation(messages: ManagerMessage[], saved: ConversationMemory | undefined,
  signal: AbortSignal, summarize: Summarize, save?: (memory: ConversationMemory) => void, onActivity?: (text: string) => void) {
  let start = saved ? messages.findIndex(item => item.id === saved.throughId) + 1 : 0
  let memory = start ? saved : undefined
  const cost = (message: ManagerMessage) => message.text.length + (message.workflowResult?.length ?? 0) + 96
  const pending = messages.slice(start)
  if (pending.length < 2 || pending.reduce((sum, item) => sum + cost(item), 0) < trigger)
    return { memory, recent: pending }

  // Never include the latest request in a historical summary.
  let end = messages.length - 1
  let size = cost(messages[end])
  while (end > start && size + cost(messages[end - 1]) <= keepRecent) size += cost(messages[--end])
  if (end === start) return { memory, recent: pending }
  onActivity?.('正在整理早期对话')
  let text = memory?.text ?? ''
  async function summarizeBatch(transcript: string) {
    signal.throwIfAborted()
    const summary = (await summarize(summaryInstructions, JSON.stringify({ previousSummary: text, transcript }), signal)).trim()
    if (!summary) throw new Error('摘要为空。')
    text = summary.slice(0, 4800)
  }
  try {
    while (start < end) {
      const batch: string[] = []
      let length = 0
      let next = start
      while (next < end && (!batch.length || length + cost(messages[next]) <= batchSize)) {
        const { role, text, workflowResult, runId, workspacePath, attachments } = messages[next++]
        const entry = JSON.stringify({ role, runId, workspacePath, attachments: attachments?.map(item => item.name) }) + '\n' + [text, workflowResult].filter(Boolean).join('\n\n')
        batch.push(entry)
        length += entry.length + 1
      }
      const transcript = batch.join('\n')
      for (let offset = 0; offset < transcript.length; offset += batchSize)
        await summarizeBatch(transcript.slice(offset, offset + batchSize))
      signal.throwIfAborted()
      const checkpoint = { throughId: messages[next - 1].id, text }
      save?.(checkpoint)
      memory = checkpoint
      start = next
    }
  } catch {
    signal.throwIfAborted()
    // Retain the last complete checkpoint and retry the remaining prefix next turn.
    onActivity?.('本轮摘要未完成，已沿用最近对话')
  }
  return { memory, recent: messages.slice(start) }
}
