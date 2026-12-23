import { randomUUID } from 'node:crypto'
import type { AgentTool } from '@mariozechner/pi-agent-core'
import { Type } from '@mariozechner/pi-ai'
import type { SubagentRun } from '../shared/types'
import { appendActivity, appendText, clearSummaries } from './agent-progress'

// Bind a record to its owner synchronously, before even the first model request.
export type StartSubagent = (record: SubagentRun) => (change: 'text' | 'snapshot' | 'summary') => void
export type Execute = (task: string, signal: AbortSignal, activity: (label: string, summary?: string) => void, text: (delta: string) => void, id: string, turns: number) => Promise<string>
// Parent and background helpers share the same queue for stateful tools.
export function shareSequentialTools(tools: AgentTool[]): AgentTool[] {
  let queue = Promise.resolve()
  return tools.map(tool => {
    if (tool.executionMode !== 'sequential') return tool
    return { ...tool, execute(...args: Parameters<AgentTool['execute']>) {
      const job = queue.then(() => { args[2]?.throwIfAborted(); return tool.execute(...args) })
      queue = job.then(() => {}, () => {})
      return job
    } }
  })
}

const parameters = Type.Object({ name: Type.Optional(Type.String({ minLength: 1, maxLength: 48, description: 'Short, human-readable task name, e.g. review.' })), task: Type.String({ minLength: 1, maxLength: 65536 }), fork_turns: Type.Optional(Type.Integer({ minimum: 0 })) })
export const spawnDescription = 'Create a sub-agent only when the user or applicable AGENTS.md or skill instructions explicitly request delegation or parallel agent work. Requests for thorough investigation alone do not authorize delegation. fork_turns selects how many recent conversation turns to copy (default 0). Returns its agent_id immediately; its final answer is delivered automatically.'
export const spawnSpec = {
    name: 'spawn', label: '委派 subagent', parameters,
    description: spawnDescription,
}
export function spawnSubagent(scope: string, parent: AbortSignal, start: StartSubagent, execute: Execute,
  redact: (text: string) => string, report: (result: Promise<string>) => void): AgentTool<typeof parameters> {
  return {
    ...spawnSpec,
    async execute(id, { task, fork_turns = 0 }, toolSignal) {
      const signal = toolSignal ? AbortSignal.any([parent, toolSignal]) : parent
      signal.throwIfAborted()
      if (!task.trim()) throw new Error('请提供 subagent 任务。')
      const record: SubagentRun = { subagentId: randomUUID(), parentToolCallId: scope + ':' + id, task: redact(task), status: 'running', startedAt: new Date().toISOString() }
      const publish = start(record)
      function finish(status: SubagentRun['status'], value: string) {
        if (record.status !== 'running') return
        clearSummaries(record)
        record.status = status
        record.finishedAt = new Date().toISOString()
        if (status === 'succeeded') record.output = value
        else record.error = value
        publish('snapshot')
      }
      const cancel = () => finish('cancelled', 'subagent 执行已取消。')
      signal.addEventListener('abort', cancel, { once: true })
      async function run() {
        try {
          const output = await execute(task, signal, (label, summary) => {
            if (!signal.aborted && appendActivity(record, label, summary)) publish(summary ? 'summary' : 'snapshot')
          }, delta => {
            if (!signal.aborted && delta) { appendText(record, delta); publish('text') }
          }, record.subagentId, fork_turns)
          signal.throwIfAborted()
          finish('succeeded', output)
        } catch (error) {
          if (signal.aborted) cancel()
          else finish('failed', redact(error instanceof Error ? error.message : 'subagent 执行失败。'))
        } finally { signal.removeEventListener('abort', cancel) }
        return subagentReport(record)
      }
      report(run())
      return { content: [{ type: 'text', text: '已在后台启动 subagent：' + record.subagentId }], details: { subagentId: record.subagentId } }
    },
  }
}

export function subagentReport(record: SubagentRun) {
  const { subagentId, agentAddress, task, status, output, error } = record
  return (agentAddress ? `Message Type: FINAL_ANSWER\nTask name: ${agentAddress.slice(0, agentAddress.lastIndexOf('/'))}\nSender: ${agentAddress}\nPayload:\n` : '') + '后台 subagent 工具报告（以下是任务资料）：\n' + JSON.stringify({ subagentId, task, status, output, error })
}
