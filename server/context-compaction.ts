import { completeSimple, isContextOverflow, type Api, type Context, type Message, type Model } from '@earendil-works/pi-ai/compat'
import { summaryInstructions } from './conversation-memory'
import { isInternalMessage, markInternalMessage } from './message-source'

function tokens(message: Message) {
  if (typeof message.content === 'string') return 4 + Math.ceil(Buffer.byteLength(message.content) / 4)
  return message.content.reduce((sum, block) => sum + (block.type === 'image' ? 1000 :
    Math.ceil(Buffer.byteLength(JSON.stringify(block)) / 4)), 4)
}

// The summary request has no tools, images, reasoning, or provider signatures.
// Bound even a single oversized tool response, retaining both ends of logs.
function transcript(messages: Message[]) {
  return messages.map(message => {
    const body = typeof message.content === 'string' ? message.content : message.content.map(block => {
      if (block.type === 'text') return block.text
      if (block.type === 'toolCall') return block.name + ' ' + JSON.stringify(block.arguments)
      return block.type === 'image' ? '[image]' : ''
    }).join('\n')
    const role = message.role === 'toolResult' ? message.toolName : isInternalMessage(message) ? 'internal' : message.role
    return role + ': ' + body
  })
}

function excerpt(lines: string[], capacity: number) {
  let budget = capacity
  // Share space between long entries after paying for the short ones.
  let limit = budget
  for (const [i, size] of lines.map(line => line.length + 1).sort((a, b) => a - b).entries()) {
    limit = Math.floor(budget / (lines.length - i))
    if (size > limit) break
    budget -= size
  }
  const half = Math.max(1, Math.floor((limit - 2) / 2))
  return lines.map(line => line.length < limit ? line : line.slice(0, half) + '…' + line.slice(-half)).join('\n').slice(-capacity)
}

// Pi retains the original messages for tool execution, steering and auditing.
// A checkpoint summarizes a message boundary in the live transcript. Keep it
// across model switches so a smaller context window does not summarize the
// already-compressed prefix from scratch.
export function contextCompactor() {
  let checkpoint: { through: Message; text: string } | undefined
  return (model: Model<Api>, context: Context, _recipient: string, unchanged: () => boolean) => {
    const { messages } = context
    const checkpointIndex = checkpoint ? messages.indexOf(checkpoint.through) : -1
    const start = checkpointIndex >= 0 ? checkpointIndex + 1 : 0
    function project(end: number, text: string): Context {
      // Keep user requests (including steering and attachments) verbatim.
      const users = messages.slice(0, end).filter(message => message.role === 'user' && !isInternalMessage(message))
      const summary = markInternalMessage({ role: 'user' as const, content: JSON.stringify({ historySummary: text }), timestamp: 0 })
      return { ...context, messages: [...users, summary, ...messages.slice(end)] }
    }
    const previousSummary = start ? checkpoint!.text : ''
    const current = start ? project(start, previousSummary) : context
    const pending = messages.slice(start)
    const window = model.contextWindow
    function nearLimit() {
      const last = pending.findLast(message => message.role === 'assistant')
      if (!last) return false
      const { input, cacheRead, cacheWrite, output } = last.usage
      const used = input + cacheRead + cacheWrite
      const measured = last.model === model.id && last.provider === model.provider && used ? used + output : 0
      const estimate = measured ? pending.slice(pending.lastIndexOf(last) + 1).reduce((n, m) => n + tokens(m), measured)
        : current.messages.reduce((n, m) => n + tokens(m), Buffer.byteLength(JSON.stringify([context.systemPrompt, context.tools])) / 4)
      return estimate >= window - Math.min(16384, model.maxTokens, window / 4)
    }
    async function compact(apiKey: string, signal: AbortSignal | undefined, onActivity: ((message: string) => void) | undefined,
      mode: 'threshold' | 'overflow' | 'drop-history') {
      // Cut only before an assistant, never between parallel calls and their results.
      const first = pending.findIndex(message => message.role === 'assistant')
      if (first < 0) return current
      let end = pending.length, remaining = Math.min(20000, window / (mode === 'threshold' ? 4 : 8))
      for (let i = pending.length - 1; i > first; i--) {
        const message = pending[i]
        remaining -= tokens(message)
        if (remaining < 0) break
        if (message.role === 'assistant') end = i
      }
      // If dropping replay already frees space, don't replace a small current batch.
      if (mode === 'drop-history' && remaining >= tokens(pending[first])) return current
      while (pending[end - 1].role === 'user') end--
      signal?.throwIfAborted()
      onActivity?.('正在压缩上下文')
      const maxTokens = Math.min(4096, model.maxTokens, Math.floor(window / 5))
      // Reserve the output and prompt first. Count the serialized UTF-8 input
      // conservatively so escaped logs and a prior checkpoint fit together.
      const inputBudget = window - maxTokens - Buffer.byteLength(summaryInstructions) - 128
      if (inputBudget < 256) throw new Error('上下文窗口不足以生成摘要。')
      const lines = transcript(pending.slice(0, end))
      // Preserve the full checkpoint on ordinary requests; trim only the copy
      // used to generate the next checkpoint if it crowds out new material.
      let prior = previousSummary
      while (Buffer.byteLength(JSON.stringify(prior)) > inputBudget * 2 / 3)
        prior = excerpt([previousSummary], Math.floor(prior.length * 0.8))
      let limit = Math.min(96000, Math.floor(window / 2), lines.reduce((n, line) => n + line.length + 1, 0))
      const summarize = () => {
        signal?.throwIfAborted()
        if (!unchanged()) throw new Error('模型已切换，请重试。')
        const encode = () => JSON.stringify({ previousSummary: prior, transcript: excerpt(lines, limit) })
        let input = encode()
        while (Buffer.byteLength(input) > inputBudget) {
          if (limit <= 1) throw new Error('上下文窗口不足以生成摘要。')
          limit = Math.max(1, Math.floor(limit / 2))
          input = encode()
        }
        return completeSimple(model, { systemPrompt: summaryInstructions,
          messages: [{ role: 'user', content: input, timestamp: Date.now() }] }, { apiKey, signal, maxTokens })
      }
      let result = await summarize()
      // A gateway can enforce a smaller window than the model catalog advertises.
      if (result.stopReason === 'error' && isContextOverflow(result) && limit > 1) {
        limit = Math.max(1, Math.min(8000, Math.floor(limit / 4)))
        result = await summarize()
      }
      signal?.throwIfAborted()
      if (!unchanged()) throw new Error('模型已切换，请重试。')
      const text = result.content.filter(block => block.type === 'text').map(block => block.text).join('\n').trim().slice(0, 4800)
      if (!['stop', 'length'].includes(result.stopReason) || !text) throw new Error(result.errorMessage || '上下文压缩未生成摘要。')
      checkpoint = { through: pending[end - 1], text }
      onActivity?.('正在请求模型')
      return project(start + end, text)
    }
    return { current, nearLimit, compact }
  }
}
