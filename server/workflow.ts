import type { AgentId, Condition, Edge, WorkflowSubagent, SubagentIcon, SubagentLoop, Workflow } from '../shared/types'
import { maxLoopIterations, reasoningEfforts, isSource } from '../shared/types'
import { maxAgentAliasLength, workflowSubagentAlias, normalizeAgentAlias } from '../shared/agent-alias'
import { HttpError } from './http'
import { resolveWorkspacePath } from './paths'

function invalid(message: string): never {
  throw new HttpError(400, message)
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid('工作流格式无效。')
  return value as Record<string, unknown>
}

export function stringField(value: unknown, label: string, limit: number, allowEmpty = false): string {
  if (typeof value !== 'string' || (!allowEmpty && !value.trim()) || value.length > limit) {
    invalid(`「${label}」无效，最多可填写 ${limit} 个字符。`)
  }
  return value
}

function id(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(value))
    invalid('工作流、subagent 或连线 ID 无效。')
  return value
}

function oneOf<T extends string>(value: unknown, options: readonly T[], label: string): T {
  if (!options.includes(value as T)) invalid(`不支持的${label}。`)
  return value as T
}

function parseLoop(value: unknown): SubagentLoop {
  const { maxIterations } = object(value)
  if (maxIterations === undefined) return {}
  if (typeof maxIterations !== 'number' || !Number.isInteger(maxIterations) || maxIterations < 1 || maxIterations > maxLoopIterations) {
    invalid(`循环轮数必须是 1 至 ${maxLoopIterations} 的整数。`)
  }
  return { maxIterations }
}

function parseSubagent(value: unknown): WorkflowSubagent {
  const node = object(value)
  if (node.source !== undefined && !isSource(node.source)) invalid('不支持的供应商。')
  const { x, y } = object(node.position)
  if (typeof x !== 'number' || !Number.isFinite(x) || typeof y !== 'number' || !Number.isFinite(y)) invalid('subagent 位置无效。')
  return {
    id: id(node.id),
    prompt: stringField(node.prompt, 'subagent 指令', 65536, true),
    agent: oneOf<AgentId>(node.agent, ['pi'], '执行 Agent'),
    ...(node.agentAlias !== undefined ? { agentAlias: parseAgentAlias(node.agentAlias) } : {}),
    ...(node.loop !== undefined ? { loop: parseLoop(node.loop) } : {}),
    ...(node.source !== undefined ? { source: node.source } : {}),
    ...(node.model !== undefined ? { model: modelId(node.model) } : {}),
    ...(node.reasoningEffort !== undefined ? { reasoningEffort: oneOf(node.reasoningEffort, reasoningEfforts, '思考强度') } : {}),
    ...(node.icon !== undefined ? { icon: oneOf<SubagentIcon>(node.icon, ['brief', 'research', 'outline', 'write'], 'subagent 图标') } : {}),
    position: { x, y },
  }
}

export function parseAgentAlias(value: unknown): string {
  const alias = normalizeAgentAlias(stringField(value, 'subagent 别名', maxAgentAliasLength, true))
  if (/[\p{Cc}\u2028\u2029]/u.test(alias)) invalid('subagent 别名应为单行文字。')
  return alias
}

export function modelId(value: unknown): string {
  const model = stringField(value, '模型', 256).trim()
  if (model.startsWith('-') || /[\u0000-\u001f\u007f]/u.test(model)) invalid('模型 ID 无效。')
  return model
}

function parseEdge(value: unknown): Edge {
  const e = object(value)
  return {
    id: id(e.id), source: id(e.source), target: id(e.target),
    condition: oneOf<Condition>(e.condition, ['always', 'success', 'failure', 'contains'], '分支条件'),
    ...(e.value !== undefined ? { value: stringField(e.value, '匹配文本', 4096, true) } : {}),
    ...(e.label !== undefined ? { label: stringField(e.label, '连线名称', 200, true) } : {}),
  }
}

// Kahn's algorithm also gives the runner a valid order for resolving joins.
export function orderedSubagents(workflow: Workflow): WorkflowSubagent[] {
  const subagentById = new Map(workflow.subagents.map((node) => [node.id, node]))
  const incoming = new Map(workflow.subagents.map((node) => [node.id, 0]))
  const outgoing = new Map(workflow.subagents.map((node) => [node.id, [] as string[]]))
  for (const edge of workflow.edges) {
    if (!subagentById.has(edge.source) || !subagentById.has(edge.target)) invalid('连线指向了不存在的 subagent。')
    outgoing.get(edge.source)!.push(edge.target)
    incoming.set(edge.target, incoming.get(edge.target)! + 1)
  }
  const ordered = workflow.subagents.filter((node) => !incoming.get(node.id))
  for (let index = 0; index < ordered.length; index++) {
    for (const target of outgoing.get(ordered[index].id)!) {
      const remaining = incoming.get(target)! - 1
      incoming.set(target, remaining)
      if (remaining === 0) ordered.push(subagentById.get(target)!)
    }
  }
  if (ordered.length !== workflow.subagents.length) invalid('连线形成了循环，请调整执行顺序。')
  return ordered
}

export function parseWorkflow(obj: Record<string, unknown>): Workflow {
  if (!Array.isArray(obj.subagents) || !Array.isArray(obj.edges) || obj.subagents.length > 500 || obj.edges.length > 10000) {
    invalid('工作流的 subagent 或连线数量无效。')
  }
  const subagents = obj.subagents.map(parseSubagent)
  const edges = obj.edges.map(parseEdge)
  if (new Set(subagents.map((t) => t.id)).size !== subagents.length || new Set(edges.map((e) => e.id)).size !== edges.length) invalid('subagent 或连线 ID 重复。')
  const workflow = {
    id: id(obj.id), name: stringField(obj.name, '工作流名称', 200),
    description: stringField(obj.description, '工作流说明', 10000, true),
    workspacePath: resolveWorkspacePath(obj.workspacePath), subagents, edges,
    updatedAt: stringField(obj.updatedAt ?? '', '更新时间', 100, true),
  }
  orderedSubagents(workflow)
  return workflow
}

export function validateForRun(workflow: Workflow) {
  if (!workflow.subagents.length) invalid('请先添加 subagent。')
  for (const node of workflow.subagents) {
    if (!node.prompt.trim()) invalid(`请先填写「${workflowSubagentAlias(node)}」的 subagent 指令。`)
    if (node.agent !== 'pi') invalid('不支持的执行 Agent。')
    if (node.loop !== undefined) parseLoop(node.loop)
  }
  if (workflow.edges.some((edge) => edge.condition === 'contains' && !edge.value?.trim())) invalid('请先填写文本分支的匹配内容。')
  orderedSubagents(workflow)
}
