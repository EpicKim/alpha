import { workflowSubagentAlias } from '../shared/agent-alias'
import type { Run } from '../shared/types'
import type { A2ASubmission, Store } from './store'

type Fields = Record<string, unknown>
export function pendingQuestion(run: Run) {
  if (run.status === 'paused') return
  for (const node of run.subagents) {
    if (node.status !== 'waiting') continue
    const question = node.questions?.find(item => item.answer === undefined)
    if (question) return question
  }
}

export function taskResult(run: Run, submission: A2ASubmission, historyLength: number, store: Store) {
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
