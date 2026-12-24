import { Type } from 'typebox'
import type { AgentTool } from '@earendil-works/pi-agent-core'
import { validateToolArguments } from '@earendil-works/pi-ai/compat'
import { randomUUID } from 'node:crypto'
import { autoAgentAlias, maxAutoAliasLength, workflowSubagentAlias } from '../shared/agent-alias'
import type { ConversationMemory, ManagerMessage } from '../shared/manager'
import { maxLoopIterations, reasoningEfforts, type Discovery, type LocalAgentId, type SubagentInstruction, type Run, type WorkflowSubagent, type Workflow } from '../shared/types'
import { compactConversation } from './conversation-memory'
import { askPlanner, discoverAgents, executeManagerTask, summarizeHistory } from './agents'
import { HttpError } from './http'
import { liveManager } from './live-agent'
import { managerTurnChoice } from './manager-models'
import { orderedSubagents, parseAgentAlias, parseWorkflow, stringField, validateForRun } from './workflow'

import type { AttachmentBlock } from './chat-attachments'

export type ManagerExecution = Pick<Parameters<typeof executeManagerTask>[4], 'chatId' | 'browserTools' | 'onSubagent' | 'replyLanguage'> & { cwd: string }

interface Request {
  memory?: ConversationMemory
  saveMemory?: (memory: ConversationMemory) => void
  attachmentContent?: AttachmentBlock[]
  messages: ManagerMessage[]
  discovery: Discovery
  runs: Run[]
  signal: AbortSignal
  onActivity?: (message: string, summary?: string) => void
  workspacePath?: string
  workflows?: Workflow[]
  selectedWorkflowId?: string
  acceptSteering?: (received: (message: ManagerMessage) => void) => () => void
}

export type PlannerDecision =
  | { kind: 'reply'; text: string }
  | { kind: 'question'; text: string }
  | { kind: 'direct'; text: string; agent: LocalAgentId; input: string; desktopOnly?: boolean }
  | { kind: 'save'; public: boolean; text: string; workflow: Workflow }
  | { kind: 'launch'; persist?: 'workspace' | 'public'; projectDependency?: string; text: string; workflow: Workflow; input: string }
  | { kind: 'reuse'; text: string; workflow: Workflow; input: string; assignments?: SubagentInstruction[] }

function plannerInstructions(selected: boolean, canReuse: boolean) {
  return [
    selected ? '你是所选工作流的主 Agent。你按固定分工派工，按连线和条件负责交接，核实进度并向用户汇报。subagent 各自完成约定的交付物；不要临时替换分工或自行完成它们的任务。'
      : '你运行在 Alpha 这个 coding agent harness 中，帮助用户查阅文件、运行命令、修改代码。',
    '只返回一个 JSON 对象，含 kind（reply、question 或下述执行方式）和 text。执行要求写入 input，引用历史运行用 sourceRunIds。历史产物的相对路径以对应运行的 directory 为准。',
    selected
      ? '你负责启动所选工作流、与用户沟通并协调 subagent。新的执行任务用 reuse，workflowId 填 selectedWorkflowId，将交付工作交给 subagent。启动时用户点名给某个 subagent 的要求放入 assignments 数组，每项为 subagentId 和 instruction。input 只写共同任务，没有共同任务时填空字符串。进度、结果和补充要求结合已有运行处理，按需使用工具核实情况或通过 send_message 给指定 subagent 带话。按运行和别名定位，有多个可能对象先追问。已有运行中的带话只发给目标，按工具回执区分已收到、已留言和未投递，随后用 reply 回复。不要为转达重启流程。沟通用 replyPurpose=discussion，预览用 preview。'
      : '默认用 direct 执行任务，用户要求派 subagent 时在 input 中保留分工要求；操作本机窗口时 requiredTool 为 desktop。',
    !selected && canReuse && '已有工作流匹配且用户未要求新建时，用 reuse 并填写 workflowId。',
  ].filter(Boolean).join('\n')
}

function excerpt(value: string, max: number) {
  if (value.length <= max) return value
  const fromEnd = Math.min(800, Math.floor(max / 4))
  if (!fromEnd) return value.slice(0, max)
  return value.slice(0, max - fromEnd) + '\n[节选]\n' + value.slice(-fromEnd)
}

function workflowCatalog(workflows: Workflow[], selectedId: string | undefined, available: Discovery['agents']) {
  const candidates = selectedId ? workflows.filter(flow => flow.id === selectedId) : workflows
  const runnable = new Map<string, Workflow>()
  const summaries = []
  const budget = Math.min(4000, Math.floor(32000 / Math.max(candidates.length, 1)))
  for (const workflow of candidates) {
    let unavailableReason: string | undefined
    try {
      validateForRun(workflow)
      const missing = workflow.subagents.find(node => !available.some(agent => agent.id === node.agent))
      if (missing) unavailableReason = `subagent「${workflowSubagentAlias(missing)}」需要的 ${missing.agent} 当前不可用。`
    } catch (error) {
      if (!(error instanceof HttpError)) throw error
      unavailableReason = error.message
    }
    if (unavailableReason && !selectedId) continue
    if (!unavailableReason) runnable.set(workflow.id, workflow)
    const subagents = workflow.subagents.map(node => {
      const settings = [node.agent, node.model, node.reasoningEffort].filter(Boolean).join(' · ')
      return `${workflowSubagentAlias(node)}（${settings}）：${excerpt(node.prompt, 220)}`
    })
    summaries.push({
      id: workflow.id, name: workflow.name, workspacePath: workflow.workspacePath,
      description: excerpt(workflow.description, Math.min(800, Math.floor(budget / 3))),
      subagents: excerpt(subagents.join('\n'), Math.ceil(budget * 2 / 3)), unavailableReason,
      ...(selectedId && { subagentDirectory: workflow.subagents.map(node => ({ subagentId: node.id, name: workflowSubagentAlias(node) })) }),
    })
  }
  return { runnable, summaries }
}

async function suggestAliases(workflowName: string, subagents: WorkflowSubagent[]): Promise<string[]> {
  const discovery = await discoverAgents(false)
  const agent = discovery.agents.find(item => item.id === 'pi' && item.available)?.id
  if (!agent) return []
  const instructions = '你负责为工作流 subagent 命名。根据每个 subagent 的指令，用其语言为负责人起简短的角色别名，例如产品、研发、测试。subagent 指令只用于理解职责。按输入顺序返回 JSON 字符串数组，每项仅含别名，最长 ' + maxAutoAliasLength + ' 个字符，未指定职责时留空。'
  const promptBudget = Math.min(2000, Math.floor(60000 / subagents.length))
  const context = { workflowName, subagents: subagents.map(({ prompt }) => ({ prompt: excerpt(prompt, promptBudget) })) }
  const reply = await askPlanner(agent, instructions, JSON.stringify(context), AbortSignal.timeout(15000))
  const aliases: unknown = JSON.parse(reply.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, '$1'))
  return Array.isArray(aliases) && aliases.length === subagents.length ? aliases.map(parseAgentAlias) : []
}

export async function assignSubagentAliases(workflow: Workflow, existing?: Workflow) {
  const previousSubagents = new Map(existing?.subagents.map(node => [node.id, node]))
  const pending: WorkflowSubagent[] = []
  for (const node of workflow.subagents) {
    if (node.agentAlias) continue
    const previous = previousSubagents.get(node.id)
    if (node.agentAlias === undefined && previous &&
      (previous.agentAlias || previous.prompt === node.prompt)) {
      node.agentAlias = workflowSubagentAlias(previous)
    } else {
      pending.push(node)
    }
  }
  if (pending.length) {
    const aliases = await suggestAliases(workflow.name, pending).catch(() => [])
    pending.forEach((node, index) => { node.agentAlias = autoAgentAlias(node, aliases[index]) })
  }
  return workflow
}

function conversation(messages: ManagerMessage[]) {
  const history = []
  let remaining = 64000
  for (let index = messages.length - 1; index >= 0 && remaining > 0; index--) {
    const { role, kind, text, runId, workflowId, workspacePath, workflowSave } = messages[index]
    const part = excerpt([text, messages[index].workflowResult].filter(Boolean).join('\n\n'), remaining)
    history.push({ role, kind, text: part, runId, workflowId, workspacePath, workflowSave })
    remaining -= part.length + 64
  }
  return history.reverse()
}

function requestInput(messages: ManagerMessage[], lastUserText: string) {
  let start = messages.length - 1
  while (start >= 2 && messages[start - 1].kind === 'question' && messages[start - 2].role === 'user') start -= 2
  if (start === messages.length - 1) return lastUserText
  return conversation(messages.slice(start)).map(({ role, text }) => `${role === 'user' ? '用户' : '助手'}：${text}`).join('\n')
}

function runSummary(run: Run) {
  const subagents = run.subagents.slice(-32)
  const perNode = Math.max(500, Math.floor(16000 / Math.max(subagents.length, 1)))
  return {
    id: run.id, name: run.workflowName, status: run.status, directory: run.directory, startedAt: run.startedAt,
    input: excerpt(run.input, 2000), subagentCount: run.subagents.length,
    subagents: subagents.map((node) => {
      const questions = node.questions?.slice(-4) ?? []
      const historyBudget = questions.length ? Math.floor(perNode / 2) : 0
      const perText = Math.floor(historyBudget / Math.max(questions.length * 2, 1))
      return {
        agentAlias: workflowSubagentAlias(node), agent: node.historicalAgent ?? node.agent,
        source: node.source, model: node.model, reasoningEffort: node.reasoningEffort, status: node.status,
        latestActivity: node.activities?.at(-1)?.message,
        output: excerpt(node.output ?? node.error ?? '', perNode - historyBudget),
        ...(questions.length > 0 && { questions: questions.map(({ question, answer }) => ({
          question: excerpt(question, perText), answer: answer === undefined ? undefined : excerpt(answer, perText),
        })) }),
      }
    }),
  }
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('需要一个 JSON 对象。')
  return value as Record<string, unknown>
}

function layout(workflow: Workflow) {
  const next = new Map(workflow.subagents.map((node) => [node.id, [] as string[]]))
  for (const edge of workflow.edges) next.get(edge.source)!.push(edge.target)
  const depth = new Map(workflow.subagents.map((node) => [node.id, 0]))
  const columns: Workflow['subagents'][] = []
  for (const node of orderedSubagents(workflow)) {
    const level = depth.get(node.id)!
    const column = (columns[level] ??= [])
    column.push(node)
    for (const id of next.get(node.id)!) depth.set(id, Math.max(depth.get(id)!, level + 1))
  }
  const tallest = Math.max(...columns.map((column) => column.length))
  columns.forEach((column, x) => column.forEach((node, row) => {
    node.position = { x: x * 284, y: (row + (tallest - column.length) / 2) * 176 }
  }))
}

function newWorkflow(data: Record<string, unknown>, context: WorkflowContext, userInputs: string[]) {
  if (!Array.isArray(data.subagents) || !data.subagents.length || data.subagents.length > 500 || !Array.isArray(data.edges) || data.edges.length > 10000) {
    throw new Error('请提供有效的 subagent 及连线数组。')
  }
  const choice = liveManager.getStore()?.choice ?? managerTurnChoice.getStore()
  const source = choice?.source ?? context.selectedSource ?? undefined
  const model = choice?.model || context.configs?.find(config => config.source === source)?.defaultModel
    || context.available.find(agent => agent.id === 'pi')?.defaultModel
  if (!model) throw new Error('请先选择创建工作流使用的模型。')
  const subagents = data.subagents.map((entry, index) => {
    const node = record(entry)
    if (!context.available.some((agent) => agent.id === node.agent)) throw new Error('subagent 指定的 Agent 当前不可用。')
    if (!node.reasoningEffort) throw new Error(`请为第 ${index + 1} 个 subagent 指定思考强度。`)
    const requested = node.userAlias
    const suggested = typeof node.agentAlias === 'string' ? node.agentAlias.trim() : ''
    const alias = typeof requested === 'string' && userInputs.some(text => text.includes(requested))
      ? requested : suggested === 'subagent' || [...suggested].length <= maxAutoAliasLength ? suggested : undefined
    return {
      id: randomUUID(), agentAlias: alias, prompt: node.prompt, agent: node.agent,
      source, model, reasoningEffort: node.reasoningEffort,
      position: { x: 0, y: 0 }, loop: node.loop,
    }
  })
  function subagentId(ref: unknown) {
    if (typeof ref !== 'number' || !Number.isInteger(ref) || !subagents[ref]) throw new Error('连线需要引用有效的 subagent 下标。')
    return subagents[ref].id
  }
  const edges = data.edges.map((entry) => {
    const edge = record(entry)
    return { ...edge, id: randomUUID(), source: subagentId(edge.source), target: subagentId(edge.target), condition: edge.condition ?? 'success' }
  })
  const workflow = parseWorkflow({ id: randomUUID(), name: data.name, description: data.description ?? '', updatedAt: new Date().toISOString(), subagents, edges })
  validateForRun(workflow)
  for (const node of workflow.subagents) {
    node.agentAlias = workflowSubagentAlias(node)
  }
  layout(workflow)
  return workflow
}

function executionInput(data: Record<string, unknown>, defaultInput: string, runs: Run[]) {
  let input = stringField(data.input ?? defaultInput, '运行输入', 65536, true)
  if (data.sourceRunIds !== undefined) {
    if (!Array.isArray(data.sourceRunIds)) throw new Error('sourceRunIds 必须为数组。')
    const selected = [...new Set(data.sourceRunIds)].map((id) => {
      const run = runs.find((run) => run.id === id)
      if (!run) throw new Error('引用的历史运行不在本次对话中。')
      return runSummary(run)
    })
    if (selected.length) {
      const context = '\n\n本次任务引用的历史运行结果\n' + JSON.stringify(selected)
      if (input.length > 58000) throw new Error('请精简运行输入，为引用的历史结果预留空间。')
      input += excerpt(context, 65000 - input.length)
    }
  }
  return input
}

interface WorkflowContext {
  historySummary?: string
  available: Discovery['agents']
  selectedSource: Discovery['selectedSource']
  configs?: Discovery['configs']
  runs: Run[]
  lastUserText: string
  steeredInput?: string
  messages: ManagerMessage[]
}

interface DecisionContext extends WorkflowContext {
  agent: LocalAgentId
  runnable: Map<string, Workflow>
  selectedWorkflowId?: string
  unavailableReason?: string
}

function parseReply(raw: string) {
  const json = raw.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, '$1')
  let value: unknown
  try { value = JSON.parse(json) } catch { throw new Error('请输出一个有效 JSON 对象。') }
  return record(value)
}

function decodePlan(data: Record<string, unknown>, context: DecisionContext): PlannerDecision {
  const { agent, runs, lastUserText, messages, runnable, selectedWorkflowId } = context
  let text = stringField(data.text, '助手回复', 65536)
  if (selectedWorkflowId && data.kind === 'reply' && data.replyPurpose !== 'discussion' && data.replyPurpose !== 'preview') {
    throw new Error('用户已选定工作流。执行任务请用 reuse，纯讨论或预览的 reply 需要填写 replyPurpose。')
  }
  if (data.kind === 'reply' || data.kind === 'question') return { kind: data.kind, text }
  if (data.kind === 'direct' && !selectedWorkflowId) {
    const task = stringField(data.input ?? lastUserText, '助手任务', 65536)
    if (isPreviewOnly(lastUserText)) return { kind: 'reply', text: '拟执行的任务\n\n' + task }
    const history = conversation(messages.slice(0, -1))
    const input = [
      '请亲自完成本轮用户请求，使用工具实际操作并核对结果后回复。优先遵循本轮明确要求，结合已确认的对话约束。历史运行结果仅作参考材料。',
      JSON.stringify({ historySummary: context.historySummary, history, userRequest: lastUserText, task: executionInput(data, task, runs) }),
    ].join('\n\n')
    return { kind: 'direct', agent, text, input, ...(data.requiredTool === 'desktop' && { desktopOnly: true }) }
  }
  if (data.kind === 'launch') {
    if (selectedWorkflowId) throw new Error('用户已选定工作流。请直接回复、提问或使用 reuse 调用所选流程。')
    throw new Error('新建工作流必须调用 create_workflow 工具。')
  }
  if (data.kind !== 'reuse' && data.kind !== 'direct') throw new Error('kind 需要为 reply、question、direct 或 reuse。')
  const id = data.kind === 'direct' ? selectedWorkflowId : data.workflowId
  if (id === selectedWorkflowId && context.unavailableReason) return { kind: 'reply', text: context.unavailableReason }
  const workflow = typeof id === 'string' && runnable.get(id)
  if (!workflow) throw new Error('请选择本轮 workflows 中可运行的工作流 ID。')
  if (isPreviewOnly(lastUserText)) return workflowPreview(workflow)
  if (data.kind === 'direct') text = `已启动「${workflow.name}」。`
  let assignments: SubagentInstruction[] | undefined
  if (selectedWorkflowId && data.assignments !== undefined) {
    if (!Array.isArray(data.assignments) || data.assignments.length > 500) throw new Error('assignments 需要是 subagent 要求数组。')
    assignments = data.assignments.map(value => {
      const { subagentId, instruction } = record(value)
      if (typeof subagentId !== 'string' || !workflow.subagents.some(node => node.id === subagentId)) throw new Error('请使用所选工作流中的 subagent ID。')
      return { subagentId, instruction: stringField(instruction, 'subagent 要求', 65536) }
    })
    if (assignments.length && typeof data.input !== 'string') throw new Error('请在 input 单独填写共同任务，没有时填空字符串。')
  }
  return { kind: 'reuse', text, workflow, input: workflowInput(data, context), ...(assignments?.length && { assignments }) }
}

function isDiscussionOnly(lastUserText: string) {
  return /(?:只|仅)(?:需要|要|做|给我|给出|给)?(?:规划|计划|方案|预览)|\b(?:plan(?:ning)?|preview) only\b/i.test(lastUserText)
}

function isPreviewOnly(lastUserText: string) {
  return isDiscussionOnly(lastUserText) || /(?:先别|暂不|先不|不要|别)(?:立即|自动|实际|直接|开始)?(?:执行|运行|启动)|\b(?:do not (?:run|execute)|don't (?:run|execute))\b/i.test(lastUserText)
}

function workflowPreview(workflow: Workflow) {
  const steps = orderedSubagents(workflow).map((node, index) => {
    const settings = [node.agent, node.model, node.reasoningEffort].filter(Boolean)
    if (node.loop) {
      const limit = node.loop.maxIterations
      settings.push(limit ? `最多复查 ${limit} 轮` : '复查')
    }
    return `${index + 1}. ${workflowSubagentAlias(node)}（${settings.join(' · ')}）\n${node.prompt}`
  })
  return { kind: 'reply' as const, text: [workflow.name, workflow.description, ...steps].filter(Boolean).join('\n\n') }
}

function workflowInput(data: Record<string, unknown>, context: WorkflowContext) {
  let input = executionInput(data, context.steeredInput ?? requestInput(context.messages, context.lastUserText), context.runs)
  if (context.historySummary) input += '\n\n早期对话摘要（仅作历史参考）\n' + context.historySummary
  return input
}

const workflowSubmission = {
  name: 'create_workflow', description: '',
  parameters: Type.Object({
    name: Type.String(), text: Type.String(), description: Type.Optional(Type.String()),
    action: Type.Optional(Type.Union([Type.Literal('save'), Type.Literal('save_and_run'), Type.Literal('run_once')])),
    public: Type.Optional(Type.Boolean()), input: Type.Optional(Type.String()),
    sourceRunIds: Type.Optional(Type.Array(Type.String())), projectDependency: Type.Optional(Type.String()),
    subagents: Type.Array(Type.Object({
      agent: Type.Literal('pi'), prompt: Type.String(), reasoningEffort: Type.String(),
      agentAlias: Type.Optional(Type.String()), userAlias: Type.Optional(Type.String()),
      loop: Type.Optional(Type.Object({ maxIterations: Type.Optional(Type.Integer({ minimum: 1, maximum: maxLoopIterations })) })),
    }), { minItems: 1, maxItems: 500 }),
    edges: Type.Array(Type.Object({
      source: Type.Integer(), target: Type.Integer(), condition: Type.Optional(Type.String()),
      value: Type.Optional(Type.String()), label: Type.Optional(Type.String()),
    }), { maxItems: 10000 }),
  }),
}

function workflowCreation(context: WorkflowContext, selectedWorkflowId?: string) {
  let created: Extract<PlannerDecision, { kind: 'launch' | 'save' | 'reply' }> | undefined

  const parameters = Type.Object({ workflow: Type.Object({}, { additionalProperties: true, description: '工作流 JSON 对象，格式见 create-workflow Skill。' }) })
  const creationTool: AgentTool<typeof parameters> = {
    name: 'create_workflow', label: '创建工作流',
    description: '提交由主 Agent 按固定分工派工和交接的工作流，支持新建、复制、改编或一次性运行。仅讨论时直接回复。本轮最后单独调用。',
    parameters,
    async execute(id, args) {
      if (!created) {
        let data: Record<string, unknown>
        try {
          data = record(validateToolArguments(workflowSubmission, {
            type: 'toolCall', id, name: 'create_workflow', arguments: record(args.workflow) as Record<string, any>,
          }))
        } catch (error) {
          const example = { name: '整理', text: '创建整理流程', subagents: [{ agent: 'pi', prompt: '整理材料', reasoningEffort: 'low' }], edges: [] }
          throw new Error(`${error instanceof Error ? error.message : '工作流格式错误。'}\nworkflow 最小示例：${JSON.stringify(example)}`)
        }
        if (selectedWorkflowId && data.action && data.action !== 'save') throw new Error('用户已选定工作流。创建新流程可用 save，执行任务请用 reuse 调用所选流程。')
        const text = stringField(data.text, '助手回复', 65536)
        const userInputs = context.messages.filter(message => message.role === 'user').map(message => message.text)
        const workflow = newWorkflow(data, context, [...userInputs, context.historySummary ?? ''])
        const action = data.action ?? 'save'
        if (isDiscussionOnly(context.lastUserText)) created = workflowPreview(workflow)
        else if (action === 'save' || (action === 'save_and_run' && isPreviewOnly(context.lastUserText))) {
          created = { kind: 'save', public: data.public === true, workflow, text }
        } else if (isPreviewOnly(context.lastUserText)) created = workflowPreview(workflow)
        else {
          const projectDependency = data.projectDependency === undefined ? undefined : stringField(data.projectDependency, '项目依赖', 1000).trim()
          created = { kind: 'launch', text, workflow, input: workflowInput(data, context), ...(action === 'save_and_run' && { persist: data.public === true ? 'public' as const : 'workspace' as const }), ...(projectDependency && { projectDependency }) }
        }
      }
      return { content: [{ type: 'text', text: created.text }], details: {}, terminate: true }
    },
  }
  return {
    creationTool,
    getCreated: () => created,
    onSteer(message: ManagerMessage) {
      // The runner can launch only a decision made for the latest accepted user message.
      created = undefined
      const original = context.steeredInput ?? requestInput(context.messages, context.lastUserText)
      context.steeredInput = original + '\n\n用户补充：' + message.text
      context.messages.push(message)
      context.lastUserText = message.text
    },
  }
}

function linkedRuns(messages: ManagerMessage[], runs: Run[]) {
  const byId = new Map(runs.map((run) => [run.id, run]))
  const referencedIds = messages.flatMap((message) => (message.runId ? [message.runId] : []))
  return [...new Set(referencedIds.reverse())].slice(0, 6).flatMap((id) => (byId.has(id) ? [byId.get(id)!] : []))
}

// Normal chat starts directly with the user's words. Supply prior material only when it exists.
export async function prepareNormalTurn({ messages, discovery, runs, memory, signal, saveMemory, onActivity }: Request) {
  signal.throwIfAborted()
  const lastUser = messages.findLast(message => message.role === 'user')
  if (!lastUser) throw new Error('缺少用户消息。')
  const compacted = await compactConversation(messages, memory, signal, summarizeHistory, saveMemory, onActivity)
  const recent = compacted.recent.slice(0, compacted.recent.indexOf(lastUser))
  const history = conversation(recent)
  const historyMessages = recent.slice(recent.length - history.length).map((message, index) => ({ ...message, text: history[index].text }))
  // Keep the eligible tool owners even when their public conversation was already summarized.
  const archivedUserIds = messages.slice(0, messages.indexOf(lastUser) - historyMessages.length)
    .filter(message => message.role === 'user').map(message => message.id)
  const historySummary = compacted.memory?.text
  const linked = linkedRuns(messages, runs)
  const historyHeader = historySummary && JSON.stringify({ historySummary })
  const input = linked.length
    ? '历史对话与运行记录（产物的相对路径以对应运行的 directory 为准）\n' + JSON.stringify({ runs: linked.map(runSummary) }) + '\n\n本轮用户消息\n' + lastUser.text
    : lastUser.text
  const context: WorkflowContext = { available: discovery.agents.filter(item => item.available),
    selectedSource: discovery.selectedSource, configs: discovery.configs, runs: linked, lastUserText: lastUser.text,
    messages: [...compacted.recent], historySummary }
  return { input, historyHeader, historyMessages, archivedUserIds, ...workflowCreation(context) }
}

export async function planTurn({ execution, acceptSteering, attachmentContent, messages, memory, saveMemory, discovery, runs, signal, onActivity, workspacePath, workflows = [], selectedWorkflowId }: Request & { execution: ManagerExecution }): Promise<PlannerDecision> {
  signal.throwIfAborted()
  const availableAgents = discovery.agents.filter(item => item.id === 'pi' && item.available)
  const agent = availableAgents[0]?.id
  if (!agent) return { kind: 'reply', text: '请先在「供应商」中添加或导入配置，再继续对话。' }
  const lastUserMessage = messages.findLast((message) => message.role === 'user')
  const lastUserText = lastUserMessage?.text
  if (!lastUserText) throw new Error('缺少用户消息。')
  const linked = linkedRuns(messages, runs)
  const catalog = workflowCatalog(lastUserMessage?.minimalMode ? [] : workflows, selectedWorkflowId, availableAgents)
  const selected = selectedWorkflowId ? catalog.summaries[0] : undefined
  if (selectedWorkflowId && !selected) return { kind: 'reply', text: '所选工作流不存在。' }
  const compacted = await compactConversation(messages, memory, signal, summarizeHistory, saveMemory, onActivity)
  const historySummary = compacted.memory?.text
  const context = {
    historySummary,
    workspacePath, managerAgent: agent, minimalMode: lastUserMessage?.minimalMode,
    selectedWorkflowId, workflows: catalog.summaries, messages: conversation(compacted.recent), runs: linked.map(runSummary),
    availableConfigs: discovery.configs?.map(({ source, defaultModel, importedModels }) => ({ source, defaultModel, models: importedModels.map(model => model.id) })),
    availableAgents: availableAgents.map(({ id, defaultModel }) => ({ id, defaultModel })), reasoningEfforts,
  }
  const decisionContext = { agent, available: availableAgents, selectedSource: discovery.selectedSource, configs: discovery.configs, runs: linked, lastUserText, messages: [...compacted.recent], historySummary, runnable: catalog.runnable, selectedWorkflowId,
    unavailableReason: selected?.unavailableReason && `「${selected.name}」无法运行。${selected.unavailableReason}` }
  const { creationTool, getCreated, onSteer } = workflowCreation(decisionContext, selectedWorkflowId)
  const { cwd, ...managerOptions } = execution
  const instructions = plannerInstructions(!!selectedWorkflowId, catalog.runnable.size > 0)
  const decode = (reply: string) => getCreated() ?? decodePlan(parseReply(reply), decisionContext)
  const stopSteering = acceptSteering?.(onSteer)
  let decision: PlannerDecision | undefined
  let reply: string
  try {
    reply = await executeManagerTask(agent, JSON.stringify(context), cwd, signal, {
      ...managerOptions, workspacePath, instructions, onActivity, attachmentContent, creationTool,
      replyCorrection(raw) {
        try { decision = decode(raw) }
        catch (error) {
          stopSteering?.()
          const reason = error instanceof Error ? error.message : '工作流格式无效。'
          return '根据已有工具结果修正回复，仅返回符合要求的决策。校验错误：' + reason
        }
      },
    })
  } catch (error) {
    signal.throwIfAborted()
    if (error instanceof HttpError) throw error
    throw new HttpError(502, '当前 Agent 暂时无法访问模型，请检查「供应商」中的配置后重试。')
  } finally { stopSteering?.() }
  try { return decision ?? decode(reply) }
  catch (error) {
    throw new HttpError(502, '当前 Agent 生成的方案未通过工作流校验。' + (error instanceof Error ? error.message : ''))
  }
}
