import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { A2AMessage } from '../shared/a2a'
import { normalizeAgentAlias, workflowSubagentAlias } from '../shared/agent-alias'
import type { Edge, Run, SubagentInstruction, WorkflowSubagent, WorkflowSubagentRun, Workflow } from '../shared/types'
import { contextRequestText } from './context-window'
import { updateContext } from '../shared/context-window'
import { Inbox } from './live-agent'
import { normalizedWorkItems, validateDispatch, workflowSupervisor, type Assignment, type Supervisor, type WorkflowRun } from './workflow-supervisor'
import type { AgentRequest } from './agents'
import { workflowContext, workflowMaterialTool, type WorkflowMaterial } from './workflow-context'
import { appendActivity, appendText, clearSummaries, liveProgress, maxLiveText } from './agent-progress'
import { InputRequired } from './clarification'
import type { ChatAttachment } from '../shared/chat-attachments'
import { attachmentBlocks } from './chat-attachments'
import { withFileAccess, fileQuestions } from './file-access'
import { HttpError } from './http'
import { resolveWorkspacePath } from './paths'
import { interrupted, Store } from './store'
import { orderedSubagents, stringField, validateForRun } from './workflow'

type Execute = (options: AgentRequest) => Promise<string>
const maxParallelSubagents = 3

function queuedNode(node: WorkflowSubagent): WorkflowSubagentRun {
  return { subagentId: node.id, agent: node.agent, agentAlias: workflowSubagentAlias(node), source: node.source,
    model: node.model, reasoningEffort: node.reasoningEffort, ...(node.loop && { loop: node.loop }), status: 'queued' }
}

function matches(edge: Edge, result: WorkflowSubagentRun): boolean {
  if (result.status === 'skipped' || result.status === 'cancelled') return false
  switch (edge.condition) {
    case 'always': return true
    case 'failure': return result.status === 'failed'
    case 'success': return result.status === 'succeeded'
    case 'contains': return result.status === 'succeeded' && !!edge.value && !!result.output?.includes(edge.value)
  }
}

function answerHistory(node: WorkflowSubagentRun): string | undefined {
  const exchanges = node.questions?.flatMap(({ question, answer }) => answer === undefined ? [] : [{ question, answer }])
  return exchanges?.length ? '本 subagent 已向用户确认的信息\n' + JSON.stringify(exchanges) : undefined
}

function priorProgress(node: WorkflowSubagentRun): string {
  let recent = node.liveText ?? ''
  const questions = node.questions ?? []
  for (let i = questions.length - 1; i >= 0 && recent.length < maxLiveText; i--) {
    const text = questions[i].progressBeforeAnswer?.liveText
    if (text) recent = recent ? (text + '\n\n' + recent).slice(-maxLiveText) : text
  }
  return recent
}

function nodeParts(node: WorkflowSubagent, run: Run, parents: WorkflowSubagentRun[]): A2AMessage['parts'] {
  const parts: A2AMessage['parts'] = [{ kind: 'text', text: node.prompt }]
  if (run.input) parts.push({ kind: 'text', text: `工作流输入\n${run.input}` })
  for (const parent of parents) {
    const result = parent.status === 'failed' ? parent.error : parent.output
    const history = answerHistory(parent)
    parts.push({ kind: 'data', data: {
      subagentId: parent.subagentId, agent: parent.historicalAgent ?? parent.agent, agentAlias: workflowSubagentAlias(parent), status: parent.status,
      artifact: { artifactId: `${run.id}/${parent.subagentId}`, name: workflowSubagentAlias(parent), parts: [
        { kind: 'text', text: result ?? '' }, ...(history ? [{ kind: 'text' as const, text: history }] : []),
      ] },
    } })
  }
  return parts
}

function handoffMaterials(message: A2AMessage): WorkflowMaterial[] {
  return message.parts.map((part, index) => {
    if (part.kind === 'text') {
      const label = index === 0 ? '当前节点职责' : part.text.split('\n', 1)[0].slice(0, 80)
      return { label, text: part.text }
    }
    const { agentAlias, status, artifact } = part.data
    const output = artifact.parts.map((item) => item.text).join('\n')
    const label = `上游 subagent「${agentAlias}」的结果`
    return { label, text: `${label}\n${status === 'failed' ? '错误：' : ''}${output}` }
  })
}

async function executeLoop(
  execute: (roundInstructions?: string) => Promise<string>, signal: AbortSignal, limit: number | undefined,
  startIteration: number | undefined, previousReport: string, onIteration: (iteration: number, previousReport: string) => void,
): Promise<string> {
  let report = startIteration === undefined ? await execute() : previousReport
  for (let iteration = startIteration ?? 1; ; iteration++) {
    signal.throwIfAborted()
    onIteration(iteration, report)
    const prompt = [
      `当前 subagent 复查，第 ${iteration} 轮${limit ? `（最多 ${limit} 轮）` : ''}。只对照当前 subagent 的职责和交付要求，检查并修复本 subagent 的成果。`,
      '报告复查后的完整交付结果，供下游使用。最后单独写一行 ALPHA_REMAINING=N，N 只统计本 subagent 仍需修复的问题数。交给其他 subagent 的工作不计入 N，也不要在本轮执行。本 subagent 交付符合要求时填写 0，即使下游工作尚未开始。',
    ].join('\n\n')
    const reply = (await execute(prompt)).trimEnd()
    signal.throwIfAborted()
    const marker = /^(?:ALPHA|GOAT)_REMAINING=(0|[1-9]\d*)$/.exec(reply.slice(reply.lastIndexOf('\n') + 1))
    if (!marker) throw new Error(`第 ${iteration} 轮缺少有效的剩余问题数。\n${reply}`)
    report = reply.slice(0, reply.lastIndexOf('\n') + 1).trimEnd()
    if (marker[1] === '0') return report || '复查完成，剩余问题数为 0。'
    if (iteration === limit) throw new Error(`本 subagent 已达到 ${limit} 轮复查上限，仍有 ${marker[1]} 个问题。\n${report}`)
  }
}

export class Runner {
  private readonly active = new Map<string, { controller: AbortController; run: Run; schedule: () => void }>()
  private readonly updates = new EventEmitter()

  constructor(private readonly store: Store, private readonly execute: Execute, private readonly supervise: Supervisor = workflowSupervisor) {}

  snapshot(id: string): Run {
    const active = this.active.get(id)
    const run = active ? { ...active.run, subagents: active.run.subagents.map(liveProgress) } : this.store.run(id)
    const fileAccess = fileQuestions('run:' + id)[0]
    return fileAccess ? { ...run, fileAccess } : run
  }
  snapshots(): Run[] { return this.store.runs().map(run => this.active.has(run.id) ? this.snapshot(run.id) : run) }
  onUpdate(id: string, listener: () => void) {
    this.updates.on(id, listener)
    return () => { this.updates.off(id, listener) }
  }
  private save(run: Run) {
    this.store.saveRun(run)
    this.updates.emit(run.id)
  }

  private readonly inboxes = new Map<string, { inbox: Inbox; remember: (text: string) => void }>()

  notificationTargets(runIds: readonly string[]) {
    return runIds.flatMap(runId => {
      const run = this.active.get(runId)?.run ?? this.store.run(runId)
      if (!this.active.has(runId) && run.status !== 'waiting' && run.status !== 'paused') return []
      return run.subagents.flatMap(node => {
        if (!['running', 'queued', 'waiting', 'paused'].includes(node.status)) return []
        const attempt = node.attempt ?? 0
        const address = JSON.stringify([runId, node.subagentId, node.status === 'running' ? attempt : attempt + 1])
        if (node.status === 'running' && !this.inboxes.has(address)) return []
        const itemIndex = node.workItemIndex ?? 0
        const item = run.orderedWorkItems?.[itemIndex]
        return [{ address, runId, subagentId: node.subagentId, name: workflowSubagentAlias(node), status: node.status,
          ...(item && { workItemIndex: itemIndex, workItem: item.length <= 120 ? item : item.slice(0, 119) + '…' }) }]
      })
    })
  }

  async notify(runIds: readonly string[], address: string, text: string, messageId: string, signal?: AbortSignal) {
    signal?.throwIfAborted()
    const target = this.notificationTargets(runIds).find(item => item.address === address)
    if (!target) throw new Error('未投递，目标已结束或状态已变化。请用空参数重新查看 subagent。')
    const live = this.inboxes.get(address)
    if (live) {
      const received = await new Promise<boolean>((resolve, reject) => live.inbox.send(text, accepted => {
        try {
          if (accepted) live.remember(text)
          resolve(accepted)
        } catch (error) { reject(error) }
      }, [], signal, true))
      if (!received) {
        signal?.throwIfAborted()
        throw new Error('目标在接收指令前已结束。')
      }
      return { target, receipt: `「${target.name}」已收到指令` }
    }
    const update = this.store.transaction(() => {
      // A second process may have resumed this paused run since it was listed.
      if (!this.notificationTargets([target.runId]).some(item => item.address === address))
        throw new Error('未投递，目标状态已变化。')
      const run = this.active.get(target.runId)?.run ?? this.store.run(target.runId)
      const node = run.subagents.find(item => item.subagentId === target.subagentId)!
      const pendingInstructions = [...(node.pendingInstructions ?? []), { messageId, text }]
      this.store.saveRun({ ...run, subagents: run.subagents.map(item => item === node ? { ...node, pendingInstructions } : item) })
      return { node, pendingInstructions }
    })
    update.node.pendingInstructions = update.pendingInstructions
    this.updates.emit(target.runId)
    return { target, receipt: `已给「${target.name}」留言，subagent 下次执行时读取。` }
  }

  // The chat edit and the stored mailboxes commit together. Publish to live subagents only after commit.
  stageWithdrawal(runIds: Set<string>, messageIds: Set<string>) {
    const updates: (() => void)[] = []
    for (const id of runIds) {
      const active = this.active.get(id)
      const run = active?.run ?? this.store.run(id)
      if (run.finishedAt) continue
      const subagents = run.subagents.map(node => {
        if (!node.pendingInstructions?.some(note => messageIds.has(note.messageId))) return node
        if (!active && (run.status === 'running' || run.status === 'queued'))
          throw new HttpError(409, '请在执行本次运行的本机服务中编辑留言。')
        const kept = node.pendingInstructions.filter(note => !messageIds.has(note.messageId))
        const pendingInstructions = kept.length ? kept : undefined
        updates.push(() => { node.pendingInstructions = pendingInstructions })
        return { ...node, pendingInstructions }
      })
      if (subagents.some((node, index) => node !== run.subagents[index])) {
        this.store.saveRun({ ...run, subagents })
        updates.push(() => this.updates.emit(id))
      }
    }
    return () => { for (const apply of updates) apply() }
  }

  start(workflow: Workflow, input: string, onQueued?: (run: Run) => void, contextId?: string, attachments?: ChatAttachment[], runWorkspace?: string, assignments?: SubagentInstruction[]): Run {
    validateForRun(workflow)
    const id = randomUUID()
    const workspacePath = resolveWorkspacePath(runWorkspace || workflow.workspacePath)
    const cwd = workspacePath ?? join(this.store.directory, 'runs', id)
    const run: WorkflowRun = {
      id, ...(attachments?.length && { attachments }), ...(contextId && { contextId }), directory: cwd, workflowId: workflow.id, workflowName: workflow.name,
      startedAt: new Date().toISOString(), status: 'queued', input,
      ...(assignments?.length && { roleAssignments: structuredClone(assignments) }),
      subagents: workflow.subagents.map(queuedNode),
    }
    for (const { subagentId, instruction } of run.roleAssignments ?? []) {
      const node = run.subagents.find(item => item.subagentId === subagentId)
      if (!node) throw new HttpError(400, '指定的 subagent 不存在。')
      ;(node.instructions ??= []).push(instruction)
    }
    // Persist the initiating action with the run before any agent starts.
    this.store.transaction(() => {
      this.store.createRun(run, workflow)
      onQueued?.(run)
    })
    const ready = workspacePath ? Promise.resolve() : mkdir(cwd, { recursive: true, mode: 0o700 })
    this.launch(workflow, run, cwd, ready)
    return structuredClone(run)
  }

  answer(id: string, questionId: string, text: string, onAnswered?: (run: Run) => void): Run {
    const answer = stringField(text, '回答', 65536).trim()
    const active = this.active.get(id)
    const { run, resume } = this.store.transaction(() => {
      const saved = this.store.run(id)
      if (saved.status === 'paused') throw new HttpError(409, '请先继续本次运行。')
      const node = saved.subagents.find(item => item.questions?.some(question => question.id === questionId))
      const question = node?.questions?.find(item => item.id === questionId)
      if (!node || !question) throw new HttpError(409, '未找到本次运行的问题，请刷新后重试。')
      if (question.answer === answer) return { run: saved }
      if (node.status !== 'waiting' || question.answer !== undefined || saved.finishedAt) throw new HttpError(409, '这个问题已结束，请刷新运行记录。')
      if (saved.status !== 'waiting' && !active) throw new HttpError(409, '请在执行本次运行的本机服务中回答。')
      const workflow = this.store.runWorkflow(id)
      const cwd = resolveWorkspacePath(saved.directory) ?? join(this.store.directory, 'runs', id)
      question.progressBeforeAnswer = {
        liveText: node.liveText, liveTextOffset: node.liveTextOffset, activities: node.activities,
      }
      node.liveText = undefined
      node.liveTextOffset = undefined
      node.activities = undefined
      question.answer = answer
      node.status = 'queued'
      if (!active) saved.status = 'queued'
      this.store.saveRun(saved)
      onAnswered?.(saved)
      return { run: saved, resume: { node, workflow, cwd } }
    })
    if (resume) {
      if (active) {
        Object.assign(active.run.subagents.find(node => node.subagentId === resume.node.subagentId)!, resume.node)
        active.schedule()
      } else { this.launch(resume.workflow, run, resume.cwd, Promise.resolve()) }
    }
    return structuredClone(run)
  }

  pause(id: string): boolean {
    const run = this.active.get(id)?.run ?? this.store.run(id)
    if (!['queued', 'running', 'waiting'].includes(run.status)) return false
    const active = this.active.get(id)
    if (!active && run.status !== 'waiting') throw new HttpError(409, '请在启动本次运行的本机服务中暂停。')
    active?.controller.abort()
    this.active.delete(id)
    run.status = 'paused'
    for (const node of run.subagents) if (node.status === 'running') node.status = 'paused'
    this.save(run)
    return true
  }

  resume(id: string) {
    const run = this.store.run(id)
    if (run.status !== 'paused') return
    const workflow = this.store.runWorkflow(id)
    const cwd = resolveWorkspacePath(run.directory) ?? join(this.store.directory, 'runs', id)
    run.status = 'queued'
    for (const node of run.subagents) if (node.status === 'paused') node.status = 'queued'
    this.save(run)
    this.launch(workflow, run, cwd, Promise.resolve())
  }

  // Save inside the caller's transaction. Stop live work only after the edit or cancellation commits.
  stageCancellation(id: string) {
    const run = this.store.run(id)
    if (!['queued', 'running', 'waiting', 'paused'].includes(run.status)) return { run }
    const active = this.active.get(id)
    if (!active && run.status !== 'waiting' && run.status !== 'paused') throw new HttpError(409, '请在启动本次运行的本机服务中取消。')
    const snapshot = active ? structuredClone(active.run) : run
    for (const node of snapshot.subagents) if (node.status === 'paused') node.status = 'queued'
    const ended = interrupted(snapshot)
    this.store.saveRun(ended)
    return { run: ended, stop: () => {
      active?.controller.abort()
      this.active.delete(id)
      this.updates.emit(id)
    } }
  }

  cancel(id: string): Run {
    const cancellation = this.store.transaction(() => this.stageCancellation(id))
    cancellation.stop?.()
    return cancellation.run
  }

  cancelAll() { for (const id of this.active.keys()) this.cancel(id) }

  private launch(workflow: Workflow, run: WorkflowRun, cwd: string, ready: Promise<unknown>) {
    const controller = new AbortController()
    const { signal } = controller
    const incoming = new Map(workflow.subagents.map((node) => [node.id, [] as Edge[]]))
    for (const edge of workflow.edges) incoming.get(edge.target)!.push(edge)
    const subagents = orderedSubagents(workflow)
    // Each pass has fresh execution IDs but uses the same immutable workflow definition.
    const passes: Map<string, WorkflowSubagentRun>[] = []
    const indexNode = (result: WorkflowSubagentRun) => {
      const index = result.workItemIndex ?? 0
      ;(passes[index] ??= new Map()).set(result.templateId ?? result.subagentId, result)
    }
    run.subagents.forEach(indexNode)
    let lastStartOrder = Math.max(0, ...run.subagents.map(node => node.startOrder ?? 0))
    // A paused run from an older version has no recorded order or role snapshot.
    for (const node of subagents) {
      const result = passes[0].get(node.id)!
      result.agentAlias = normalizeAgentAlias(result.agentAlias) || workflowSubagentAlias(node)
      if (result.startOrder === undefined && (result.questions?.length || ['running', 'succeeded', 'failed'].includes(result.status))) result.startOrder = ++lastStartOrder
    }
    const planPasses = (items: string[]) => {
      run.orderedWorkItems = items
      for (let i = passes.length; i < items.length; i++) {
        for (const node of workflow.subagents) {
          const next = queuedNode(node)
          next.subagentId = randomUUID()
          next.templateId = node.id
          next.workItemIndex = i
          const instructions = run.roleAssignments?.filter(item => item.subagentId === node.id).map(item => item.instruction)
          if (instructions?.length) next.instructions = instructions
          run.subagents.push(next)
          indexNode(next)
        }
      }
    }
    let supervising = false
    const fail = (error: unknown) => {
      if (signal.aborted) return
      controller.abort()
      this.active.delete(run.id)
      const reason = error instanceof Error ? error.message : '工作流调度失败。'
      const ended = interrupted(run, reason)
      ended.status = 'failed'
      ended.report = reason
      this.save(ended)
    }
    const schedule = () => {
      if (signal.aborted || supervising) return
      run.status = 'running'
      const running = run.subagents.filter(node => node.status === 'running').length
      const passIndex = passes.findIndex(pass => [...pass.values()].some(node => ['queued', 'running', 'waiting'].includes(node.status)))
      const results = passes[passIndex] ?? passes.at(-1)!
      // Finish failure branches in their own pass, then skip dependent work items.
      if (passIndex > 0 && [...passes[passIndex - 1].values()].some(node => node.status === 'failed')) {
        for (const pass of passes.slice(passIndex)) for (const result of pass.values()) result.status = 'skipped'
      }
      const batch = new Map<string, { result: WorkflowSubagentRun; parts: A2AMessage['parts'] }>()
      for (const node of subagents) {
        if (running + batch.size >= maxParallelSubagents) break
        const result = results.get(node.id)!
        if (result.status !== 'queued') continue
        const edges = incoming.get(node.id)!
        if (edges.some(edge => ['queued', 'running', 'waiting'].includes(results.get(edge.source)!.status))) continue
        const sources = new Set(edges.filter(edge => matches(edge, results.get(edge.source)!)).map(edge => edge.source))
        if (edges.length && !sources.size) { result.status = 'skipped'; continue }
        const parents = [...sources].map(source => results.get(source)!)
        if (!edges.length && passIndex > 0) {
          parents.push(...[...passes[passIndex - 1].values()].filter(parent => parent.status === 'succeeded'))
        }
        const parts = nodeParts(node, run, parents)
        const progress = priorProgress(result)
        if (progress) parts.push({ kind: 'text', text: '结合先前进展和工作区现状继续执行：\n' + progress })
        batch.set(result.subagentId, { result, parts })
      }
      const launchBatch = (assignments: Assignment[]) => {
        const notes = new Map(assignments.map(({ id, instruction }) => [id, instruction]))
        for (const [id, { result, parts }] of batch) {
          const item = run.orderedWorkItems?.[passIndex]
          if (item) parts.splice(1, 0, { kind: 'text', text: `当前交付项（${passIndex + 1}/${run.orderedWorkItems!.length}）\n${item}` })
          result.status = 'running'
          result.startOrder ??= ++lastStartOrder
          const note = notes.get(id)?.trim()
          if (note) (result.instructions ??= []).push(note)
          void this.runSubagent(run, result, parts, cwd, signal).then(finished => {
            if (signal.aborted) return
            clearSummaries(result)
            Object.assign(result, finished)
            if (supervising) this.save(run)
            else schedule()
          }).catch(fail)
        }
      }
      const waiting = run.subagents.some(node => node.status === 'waiting')
      const complete = (fulfilled: boolean) => {
        this.active.delete(run.id)
        run.status = !fulfilled || run.subagents.some(node => node.status === 'failed') ? 'failed' : 'succeeded'
        run.finishedAt = new Date().toISOString()
      }
      // Conditional branches can consume the last queued node without launching a worker.
      if (!batch.size && !running && !waiting && run.subagents.some(node => node.status === 'queued')) {
        schedule()
        return
      }
      if (batch.size || (!running && !waiting)) {
        supervising = true
        const ready = [...batch.keys()]
        this.save(run)
        void this.supervise({ workflow, run: structuredClone(run), ready, signal }).then(decision => {
          if (signal.aborted) return
          supervising = false
          if (batch.size) {
            if (!('assignments' in decision)) throw new Error('主 Agent 不能提前结束工作流。')
            validateDispatch(ready, decision.assignments)
            if (decision.orderedWorkItems) {
              if (run.orderedWorkItems || lastStartOrder) throw new Error('已开始的工作流不能重新规划交付项。')
              planPasses(normalizedWorkItems(decision.orderedWorkItems, subagents.length))
            }
            launchBatch(decision.assignments)
            schedule() // a child may have reported while the manager was deciding
          } else {
            if (!('report' in decision) || !decision.report.trim()) throw new Error('主 Agent 未提交最终汇报。')
            run.report = decision.report
            complete(decision.fulfilled)
            this.save(run)
          }
        }).catch(fail)
        return
      }
      if (!running) { this.active.delete(run.id); run.status = 'waiting' }
      this.save(run)
    }
    this.active.set(run.id, { controller, run, schedule })
    void ready.then(schedule).catch(fail)
  }

  private async runSubagent(run: Run, result: WorkflowSubagentRun, parts: A2AMessage['parts'], cwd: string, signal: AbortSignal): Promise<WorkflowSubagentRun> {
    const { subagentId, agent, agentAlias, source, model, reasoningEffort } = result
    const history = answerHistory(result)
    if (history) parts.push({ kind: 'text', text: history })
    const invoke = (roundInstructions?: string) => {
      let firstChunk = true
      let checkpoint = Date.now()
      const attempt = result.attempt = (result.attempt ?? 0) + 1
      const address = JSON.stringify([run.id, subagentId, attempt])
      const inbox = new Inbox()
      this.inboxes.set(address, { inbox, remember: text => {
        ;(result.instructions ??= []).push(text)
        this.save(run)
      } })
      const close = () => { this.inboxes.delete(address); inbox.close() }
      signal.addEventListener('abort', close, { once: true })

      // Keep queued notes editable through model/tool setup. Freeze the handoff at first read.
      let deliveredParts: A2AMessage['parts'] | undefined
      const takeParts = () => {
        if (deliveredParts) return deliveredParts
        signal.throwIfAborted()
        if (result.pendingInstructions?.length) {
          ;(result.instructions ??= []).push(...result.pendingInstructions.map(note => note.text))
          delete result.pendingInstructions
          this.save(run)
        }
        deliveredParts = [...parts, ...(result.instructions ?? []).map(text => ({
          kind: 'text' as const, text: 'alpha 转达给本 subagent 的要求：\n' + text,
        }))]
        if (roundInstructions) {
          if (result.output) deliveredParts.push({ kind: 'text', text: `${result.iteration === 1 ? '本 subagent 执行结果' : '上一轮复查报告'}\n${result.output}` })
          deliveredParts.push({ kind: 'text', text: roundInstructions })
        }
        return deliveredParts
      }
      const handoff: A2AMessage = {
        kind: 'message', role: 'user', messageId: randomUUID(), contextId: run.contextId ?? run.id,
        metadata: { workflowId: run.workflowId, runId: run.id, subagentId, templateId: result.templateId, agent, agentAlias },
        get parts() { return takeParts() },
      }
      let materials: WorkflowMaterial[] | undefined
      const getMaterials = () => materials ??= handoffMaterials(handoff)
      return withFileAccess('run:' + run.id, subagentId, () => this.execute({
        contextRecorder: {
          chatId: 'run:' + run.id,
          onContext: (snapshot, newRequest, helperId) => {
            if (signal.aborted) return
            const owner = helperId ? result.subagents?.find(child => child.subagentId === helperId) : result
            if (!owner) return
            owner.contextWindow = updateContext(owner.contextWindow, snapshot, newRequest)
            const scope = 'run:' + run.id
            this.store.transaction(() => {
              const captured = newRequest && snapshot.detailId && contextRequestText(scope, snapshot.detailId)
              if (captured && snapshot.detailId) this.store.saveContextText(scope, JSON.stringify([subagentId, helperId]), snapshot.detailId, captured.items)
              this.store.saveRun(run)
            })
            this.updates.emit(run.id)
          },
        },
        onSubagent: record => {
          signal.throwIfAborted()
          record.executionId = handoff.messageId
          record.iteration = result.iteration
          record.attempt = attempt
          ;(result.subagents ??= []).push(record)
          this.save(run)
          return change => {
            if (signal.aborted) return
            if (change === 'summary') { this.updates.emit(run.id); return }
            if (change !== 'text' || Date.now() - checkpoint >= 1000) {
              this.save(run)
              checkpoint = Date.now()
            } else this.updates.emit(run.id)
          }
        },
        agent, source, model, reasoningEffort, inbox,
        attachmentContent: attachmentBlocks(this.store, run.attachments), handoff,
        materialTool: workflowMaterialTool(getMaterials),
        get prompt() { return workflowContext(getMaterials()).prompt }, cwd, signal, loopReport: !!roundInstructions,
        onText: delta => {
          if (!delta || signal.aborted || result.status !== 'running') return
          const previous = result.liveText ?? ''
          const separator = firstChunk && previous ? '\n\n' : ''
          firstChunk = false
          appendText(result, separator + delta)
          if (Date.now() - checkpoint >= 1000) {
            this.store.saveRun(run)
            checkpoint = Date.now()
          }
          this.updates.emit(run.id)
        },
        onActivity: (message, summary) => {
          if (signal.aborted || result.status !== 'running' || !appendActivity(result, message, summary)) return
          if (summary) this.updates.emit(run.id)
          else this.save(run)
        },
      }), () => this.store.permissionMode, () => this.updates.emit(run.id)).finally(() => {
        signal.removeEventListener('abort', close)
        close()
      })
    }
    try {
      const output = result.loop
        ? await executeLoop(invoke, signal, result.loop.maxIterations, result.iteration, result.output ?? '', (iteration, report) => {
            result.iteration = iteration
            result.output = report || undefined
            this.save(run)
          })
        : await invoke()
      return { ...result, status: 'succeeded', output }
    } catch (error) {
      if (error instanceof InputRequired) {
        return { ...result, status: 'waiting', questions: [...(result.questions ?? []), { id: randomUUID(), question: error.message }] }
      }
      return { ...result, status: 'failed', output: undefined, error: error instanceof Error ? error.message : 'Agent 执行失败。' }
    }
  }
}
