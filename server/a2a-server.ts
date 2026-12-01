import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { setTimeout as wait } from 'node:timers/promises'
import { isDeepStrictEqual } from 'node:util'
import { workflowSubagentAlias } from '../shared/agent-alias'
import type { Run, Workflow } from '../shared/types'
import { HttpError, json, readJson } from './http'
import { Runner } from './runner'
import { Store, type A2ASubmission } from './store'
import { stringField, validateForRun } from './workflow'

type Fields = Record<string, unknown>
class RpcError extends Error {
  constructor(readonly code: number, message: string) { super(message) }
}

function object(value: unknown): Fields {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new RpcError(-32602, '参数需要为 JSON 对象。')
  return value as Fields
}

function identifier(value: unknown) {
  return stringField(value, 'ID', 512)
}

function readHistoryLength(value: unknown) {
  if (value === undefined) return 0
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new RpcError(-32602, 'historyLength 需要是非负整数。')
  }
  return value
}

function inputFor(message: Fields) {
  if (message.kind !== 'message' || message.role !== 'user' || !Array.isArray(message.parts) || !message.parts.length) {
    throw new RpcError(-32602, '需要一条包含 parts 的 user Message。')
  }
  const parts = message.parts.map(value => {
    const part = object(value)
    if (part.kind === 'text') return stringField(part.text, '文字内容', 65536, true)
    if (part.kind === 'data') return JSON.stringify(object(part.data))
    throw new RpcError(-32005, '工作流支持 text 和 data 部件。')
  })
  return stringField(parts.join('\n\n'), '运行输入', 65536)
}

function pendingQuestion(run: Run) {
  if (run.status === 'paused') return
  for (const node of run.subagents) {
    if (node.status !== 'waiting') continue
    const question = node.questions?.find(item => item.answer === undefined)
    if (question) return question
  }
}

function taskResult(run: Run, submission: A2ASubmission, historyLength: number, store: Store) {
  const states = {
    queued: 'submitted', running: 'working', paused: 'working', waiting: 'input-required', succeeded: 'completed',
    failed: 'failed', cancelled: 'canceled', skipped: 'completed',
  }
  const errors = run.subagents.filter(node => node.error).map(node => workflowSubagentAlias(node) + '：' + node.error)
  const statusText = [run.report, ...errors].filter(Boolean).join('\n')
  const { contextId } = submission
  const question = pendingQuestion(run)
  const message = (role: string, messageId: string, text: string) => ({
    kind: 'message', role, messageId, taskId: run.id, contextId, parts: [{ kind: 'text', text }],
  })
  const questionMessage = (item: { id: string; question: string; options?: string[] }) => ({
    ...message('agent', item.id, item.question), metadata: { questionId: item.id, ...(item.options && { options: item.options }) },
  })
  function history() {
    const entries: Fields[] = [{ ...submission.message, contextId, taskId: run.id }]
    const questions = new Map(run.subagents.flatMap(node => (node.questions ?? []).map(item => [item.id, item] as const)))
    for (const reply of store.a2aReplies(run.id)) {
      const item = questions.get(reply.questionId)
      if (item) entries.push(questionMessage(item))
      entries.push({ ...reply.message, contextId, taskId: run.id })
      questions.delete(reply.questionId)
    }
    for (const item of questions.values()) {
      entries.push(questionMessage(item))
      if (item.answer !== undefined) entries.push(message('user', item.id + '-answer', item.answer))
    }
    return entries.slice(-historyLength)
  }
  return {
    kind: 'task',
    id: run.id,
    contextId,
    status: {
      state: question ? 'input-required' : states[run.status],
      ...(run.finishedAt && { timestamp: run.finishedAt }),
      ...(question ? { message: questionMessage(question) }
        : statusText && { message: message('agent', run.id + '-status', statusText) }),
    },
    artifacts: run.subagents.filter(node => node.status === 'succeeded' && node.output !== undefined).map(node => ({
      artifactId: node.subagentId,
      name: workflowSubagentAlias(node),
      parts: [{ kind: 'text', text: node.output }],
      metadata: { subagentId: node.subagentId, agent: node.historicalAgent ?? node.agent },
    })),
    ...(historyLength > 0 && { history: history() }),
  }
}

function runnable(workflow: Workflow) {
  try { validateForRun(workflow); return true } catch { return false }
}

function card(origin: string, workflows: Workflow[], workflow?: Workflow) {
  const base = origin + '/api/a2a'
  return {
    protocolVersion: '0.3.0', version: '0.1.0',
    name: workflow?.name ?? 'Alpha',
    description: workflow?.description || (workflow ? workflow.name : '使用 params.metadata.workflowId 选择工作流，或直接访问该工作流的专属端点。'),
    url: workflow ? base + '/' + workflow.id : base,
    preferredTransport: 'JSONRPC',
    capabilities: { streaming: false, pushNotifications: false },
    defaultInputModes: ['text/plain', 'application/json'], defaultOutputModes: ['text/plain'],
    skills: workflows.map(item => ({
      id: item.id, name: item.name, description: item.description || item.name,
      tags: ['workflow'],
    })),
  }
}

export class A2AServer {
  constructor(private readonly store: Store, private readonly runner: Runner) {}

  private submissionFor(id: string, workflowId?: string) {
    const submission = this.store.a2aByRun(id)
    if (!submission || (workflowId && submission.workflowId !== workflowId)) {
      throw new RpcError(-32001, 'Task 不存在。')
    }
    return submission
  }

  private rejectRecursiveCall(target: string, message: Fields, contextId: string) {
    let metadata = message.metadata
    const seen = new Set<string>()
    while (metadata) {
      const { runId, workflowId } = object(metadata)
      if (typeof runId !== 'string' || seen.has(runId)) return
      seen.add(runId)
      let parent: Run
      try {
        parent = this.store.run(runId)
      } catch (err) {
        if (err instanceof HttpError && err.status === 404) return
        throw err
      }
      if (parent.workflowId !== workflowId || (parent.contextId ?? parent.id) !== contextId) return
      if (parent.workflowId === target) throw new RpcError(-32602, '工作流交接形成了递归调用。')
      metadata = this.store.a2aByRun(parent.id)?.message.metadata
    }
  }

  private start(workflowId: string, message: Fields) {
    const messageId = identifier(message.messageId)
    const contextId = message.contextId === undefined ? randomUUID() : identifier(message.contextId)
    const input = inputFor(message)
    const previous = this.store.a2aByMessage(workflowId, messageId)
    const existing = (saved: A2ASubmission) => {
      if (!isDeepStrictEqual(saved.message, message)) throw new RpcError(-32602, '此 messageId 已用于另一条消息。')
      return this.submissionFor(saved.runId, workflowId)
    }
    if (previous) return existing(previous)
    const conflict = new Error('Concurrent submission')
    if (message.taskId !== undefined) {
      const submission = this.submissionFor(identifier(message.taskId), workflowId)
      if (message.contextId !== undefined && contextId !== submission.contextId) {
        throw new RpcError(-32602, '消息的 contextId 与 Task 不一致。')
      }
      const run = this.store.run(submission.runId)
      const pending = pendingQuestion(run)
      if (!pending) throw new RpcError(-32004, '此工作流当前未等待回答。')
      const requested = object(message.metadata ?? {}).questionId
      const questionId = requested === undefined ? pending.id : identifier(requested)
      if (requested !== undefined && !run.subagents.some(node => node.status === 'waiting' &&
          node.questions?.some(item => item.id === questionId && item.answer === undefined))) {
        throw new RpcError(-32004, '此问题已结束，请获取当前 Task 状态。')
      }
      try {
        this.runner.answer(run.id, questionId, input, () => {
          if (!this.store.addA2AReply({ ...submission, questionId, message }, messageId)) throw conflict
        })
      } catch (err) {
        const saved = this.store.a2aByMessage(workflowId, messageId)
        if (saved) return existing(saved)
        throw err
      }
      return submission
    }
    this.rejectRecursiveCall(workflowId, message, contextId)
    const workflow = this.store.workflow(workflowId)
    // The run and its deduplication record share Runner.start's transaction, including across processes.
    try {
      const run = this.runner.start(workflow, input, queued => {
        if (!this.store.addA2ASubmission({ workflowId, runId: queued.id, contextId, message }, messageId)) throw conflict
      }, contextId)
      return { workflowId, runId: run.id, contextId, message }
    } catch (err) {
      if (err === conflict) return existing(this.store.a2aByMessage(workflowId, messageId)!)
      throw err
    }
  }

  private async dispatch(method: string, params: Fields, workflowId: string | undefined, signal: AbortSignal) {
    if (method === 'message/send') {
      const configuration = object(params.configuration ?? {})
      if (configuration.blocking !== undefined && typeof configuration.blocking !== 'boolean') {
        throw new RpcError(-32602, 'blocking 需要为布尔值。')
      }
      if (configuration.pushNotificationConfig !== undefined) throw new RpcError(-32003, '此端点不支持推送通知。')
      const modes = configuration.acceptedOutputModes
      if (modes !== undefined && (!Array.isArray(modes) || !modes.includes('text/plain'))) {
        throw new RpcError(-32005, '此端点返回 text/plain。')
      }
      const historyLength = readHistoryLength(configuration.historyLength)
      const message = object(params.message)
      const selection = object(params.metadata ?? {}).workflowId
      const selected = workflowId ?? (selection === undefined && message.taskId !== undefined
        ? this.submissionFor(identifier(message.taskId)).workflowId : identifier(selection))
      const submission = this.start(selected, message)
      let run = this.store.run(submission.runId)
      while (configuration.blocking && !run.finishedAt && !pendingQuestion(run)) {
        await wait(200, undefined, { signal })
        run = this.store.run(run.id)
      }
      return taskResult(run, submission, historyLength, this.store)
    }
    if (method !== 'tasks/get' && method !== 'tasks/cancel') throw new RpcError(-32601, '方法不存在。')
    const historyLength = readHistoryLength(params.historyLength)
    const submission = this.submissionFor(identifier(params.id), workflowId)
    let run = this.store.run(submission.runId)
    if (method === 'tasks/cancel') {
      if (run.finishedAt && run.status !== 'cancelled') throw new RpcError(-32002, '已结束的 Task 无法取消。')
      try { run = this.runner.cancel(run.id) } catch (err) {
        if (err instanceof HttpError && err.status === 409) throw new RpcError(-32002, err.message)
        throw err
      }
    }
    return taskResult(run, submission, historyLength, this.store)
  }

  async handle(req: IncomingMessage, res: ServerResponse, url: URL) {
    const wellKnown = '/.well-known/agent-card.json'
    const route = /^\/api\/a2a(?:\/([A-Za-z0-9_-]+))?(\/\.well-known\/agent-card\.json)?$/.exec(url.pathname)
    if (!route && url.pathname !== wellKnown) return false
    const workflowId = route?.[1]
    if (!route || route[2]) {
      if (req.method !== 'GET') throw new HttpError(405, '请使用 GET 获取 Agent Card。')
      const workflow = workflowId ? this.store.workflow(workflowId) : undefined
      const workflows = workflow ? [workflow] : this.store.workflows().filter(runnable)
      json(res, 200, card(url.origin, workflows, workflow))
      return true
    }
    if (req.method !== 'POST') throw new HttpError(405, '请使用 POST 发送 JSON-RPC 请求。')
    const controller = new AbortController()
    const disconnect = () => controller.abort()
    res.once('close', disconnect)
    let id: string | number | null = null
    try {
      let body: unknown
      try { body = await readJson(req) } catch (err) {
        if (err instanceof HttpError && err.status === 400) throw new RpcError(-32700, 'JSON 解析失败。')
        throw err
      }
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new RpcError(-32600, '无效的 JSON-RPC 请求。')
      const request = body as Fields
      if (request.jsonrpc !== '2.0' || typeof request.method !== 'string' ||
          (typeof request.id !== 'string' && typeof request.id !== 'number')) {
        throw new RpcError(-32600, '需要提供含有 id 的 JSON-RPC 2.0 请求。')
      }
      id = request.id
      const result = await this.dispatch(request.method, object(request.params ?? {}), workflowId, controller.signal)
      json(res, 200, { jsonrpc: '2.0', id, result })
    } catch (error) {
      if (controller.signal.aborted) return true
      if (error instanceof HttpError && (error.status === 413 || error.status === 415)) throw error
      const rpc = error instanceof RpcError ? error : error instanceof HttpError
        ? new RpcError(-32602, error.message) : new RpcError(-32603, '本机服务处理请求失败。')
      json(res, 200, { jsonrpc: '2.0', id, error: { code: rpc.code, message: rpc.message } })
    } finally {
      res.removeListener('close', disconnect)
    }
    return true
  }
}
