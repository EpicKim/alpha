import { Buffer } from 'node:buffer'
import { createHash, randomUUID } from 'node:crypto'
import type { Context, Usage } from '@earendil-works/pi-ai/compat'
import type { ContextItem, ContextKind, ContextSnapshot } from '../shared/context-window'

const estimate = (text: string) => Math.ceil(Buffer.byteLength(text) / 4)

// Keep recently superseded requests readable while their detail dialog is open.
const recentText = new Map<string, { chatId: string; replyId?: string; items: Map<string, string[]> }>()
export function contextRequestText(chatId: string, id: string) {
  const request = recentText.get(id)
  if (request?.chatId === chatId) return request
}

export function describeContext(context: Context, model: string, capacity: number, project: string, memory: string,
  { chatId, redact }: { chatId?: string; redact: (value: string) => string }): ContextSnapshot {
  const groups = new Map<string, ContextItem>()
  const text = new Map<string, string[]>()
  function add(kind: ContextKind, name: string, tokens: number, body: string) {
    if (!tokens) return
    const key = kind + '/' + name
    const item = groups.get(key)
    if (item) { item.tokens += tokens; item.count++; text.get(key)!.push(redact(body)) }
    else {
      groups.set(key, { kind, name, tokens, count: 1 })
      text.set(key, [redact(body)])
    }
  }
  let system = context.systemPrompt ?? ''
  function section(kind: ContextKind, name: string, content: string) {
    if (!content || !system.includes(content)) return
    system = system.replace(content, '')
    add(kind, name, estimate(content), content)
  }
  section('system', '项目约定', project)
  section('memory', '长期记忆', memory)
  section('skills', '技能目录', system.match(/<available_skills>[\s\S]*?<\/available_skills>/)?.[0] ?? '')
  add('system', 'Agent 提示词', estimate(system), system)
  for (const tool of context.tools ?? []) {
    const definition = { name: tool.name, description: tool.description, parameters: tool.parameters }
    add('tools', tool.name, estimate(JSON.stringify(definition)), JSON.stringify(definition, null, 2))
  }
  let turn = 0
  for (const message of context.messages) {
    if (message.role === 'user') turn++
    const result = message.role === 'toolResult'
    const name = result ? message.toolName : '第 ' + Math.max(turn, 1) + ' 轮'
    let kind: ContextKind = result ? 'results' : 'chat'
    if (result && (name === 'read' || name === 'grep' || name === 'read_file')) kind = 'files'
    if (result && name === 'read_skill') kind = 'skills'
    if (result && name === 'memory') kind = 'memory'
    let tokens = 4
    const pieces: string[] = []
    if (typeof message.content === 'string') {
      tokens += estimate(message.content)
      pieces.push(message.content)
    }
    else for (const block of message.content) {
      if (block.type === 'image') add('files', '图片', 1000, block.mimeType)
      else if (block.type === 'text') { tokens += estimate(block.text); pieces.push(block.text) }
      else if (block.type === 'thinking') { tokens += estimate(block.thinking); pieces.push('（推理片段）') }
      else {
        tokens += estimate(JSON.stringify([block.name, block.arguments]))
        pieces.push(block.name + '\n' + JSON.stringify(block.arguments, null, 2))
      }
    }
    const role = result ? '工具结果' : message.role === 'user' ? '用户' : '助手'
    add(kind, name, tokens, [role, ...pieces].join('\n'))
  }
  const items = [...groups.values()].sort((a, b) => b.tokens - a.tokens)
  const detailId = chatId ? randomUUID() : undefined
  if (chatId && detailId) {
    recentText.set(detailId, { chatId, items: text })
    if (recentText.size > 10) recentText.delete(recentText.keys().next().value!)
  }
  return { detailId, model, capacity, used: items.reduce((sum, item) => sum + item.tokens, 0), measured: false, items }
}

export function applyUsage(snapshot: ContextSnapshot, usage: Usage): ContextSnapshot {
  const used = usage.input + usage.cacheRead + usage.cacheWrite
  if (!Number.isSafeInteger(used) || used <= 0 || !snapshot.used) return snapshot
  // Round cumulative shares so the estimated parts still add up to the provider's input count.
  let estimated = 0, allocated = 0
  const items = snapshot.items.map(item => {
    estimated += item.tokens
    const cumulative = Math.round(estimated / snapshot.used * used)
    const tokens = cumulative - allocated
    allocated = cumulative
    return { ...item, tokens }
  })
  return { ...snapshot, used, measured: true, cacheRead: usage.cacheRead, items }
}

// Compare Pi's serialized inputs, before any WebSocket delta is applied. Keep
// only digests in memory and advance the baseline on successful responses.
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value) ?? '').digest('base64url')
const lastInputs = new Map<string, { session: string; system: string; tools: string; settings: string; messages: string[] }>()

// Pi moves the ephemeral breakpoint to the latest message, wrapping plain
// text in a block when needed. Ignore just this transport metadata, never
// fields with the same name inside a tool payload.
function messageDigest(message: { content?: unknown } | null) {
  if (!Array.isArray(message?.content)) return digest(message)
  const blocks = message.content.map(block => {
    if (block?.cache_control?.type !== 'ephemeral') return block
    const { cache_control: _control, ...content } = block
    return content
  })
  const [only] = blocks
  const content = blocks.length === 1 && only?.type === 'text' && Object.keys(only).length === 2 && typeof only.text === 'string'
    ? only.text : blocks
  return digest({ ...message, content })
}

export function capturePrefix(chat: string, session: string, payload: unknown) {
  if (!payload || typeof payload !== 'object') return
  const data = payload as Record<string, unknown>
  const items = data.input ?? data.messages
  if (!Array.isArray(items)) return
  const first = items[0]
  const inline = first?.role === 'system' || first?.role === 'developer'
  const next = {
    session, system: digest([data.instructions, data.system, inline ? first : undefined]),
    tools: digest(data.tools),
    settings: digest([data.reasoning, data.reasoning_effort, data.thinking, data.output_config,
      data.enable_thinking, data.chat_template_kwargs, data.tool_choice]),
    messages: (inline ? items.slice(1) : items).map(messageDigest),
  }
  return (): ContextSnapshot['prefixChange'] => {
    const previous = lastInputs.get(chat)
    lastInputs.delete(chat)
    lastInputs.set(chat, next)
    if (lastInputs.size > 64) lastInputs.delete(lastInputs.keys().next().value!)
    if (!previous) return
    if (previous.session !== session) return 'route'
    if (previous.system !== next.system) return 'system'
    if (previous.tools !== next.tools) return 'tools'
    if (previous.settings !== next.settings) return 'settings'
    const index = previous.messages.findIndex((hash, i) => hash !== next.messages[i])
    return index < 0 ? 'unchanged' : index + 1
  }
}
