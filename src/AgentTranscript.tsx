import { t } from './locale'
import { memo, useId, useState, type ReactNode } from 'react'
import { Activity, ChevronRight, CircleSmall, LoaderCircle, Sparkles } from 'lucide-react'
import { transientPhases, type RunStatus, type AgentActivity, type WorkflowSubagentRun } from '../shared/types'
import { AgentMarkdown, CopyText } from './AgentMarkdown'
import { QuestionExchange } from './RunQuestions'
import { ToolRow } from './ToolCalls'

interface TranscriptProps {
  activities?: AgentActivity[]
  liveText?: string
  liveTextOffset?: number
  output?: string
  active?: boolean
  status?: RunStatus
  label: string
}

export const WorkflowSubagentTranscript = memo(function WorkflowSubagentTranscript({ node, label, onAnswer, submitOnEnter }: {
  node: WorkflowSubagentRun
  label: string
  onAnswer?: (id: string, answer: string) => Promise<void>
  submitOnEnter?: boolean
}) {
  const ongoing = ['queued', 'running', 'waiting'].includes(node.status)
  const output = ongoing && (node.liveText || (node.iteration ?? 0) > 1) ? undefined : node.output
  const turns: ReactNode[] = []
  let turnKey = 'initial'
  for (const item of node.questions ?? []) {
    if (item.answer === undefined) break
    if (item.progressBeforeAnswer) {
      turns.push(<AgentTranscript key={turnKey} {...item.progressBeforeAnswer} label={label} />)
    }
    turns.push(<QuestionExchange key={item.id} item={item} alias={label} />)
    turnKey = 'after-' + item.id
  }
  turns.push(<AgentTranscript key={turnKey} {...node} label={label} active={node.status === 'running'} output={output} />)
  const pending = node.questions?.at(-1)
  if (pending && pending.answer === undefined) {
    turns.push(<QuestionExchange key={pending.id} item={pending} alias={label} submitOnEnter={submitOnEnter}
      onAnswer={node.status === 'waiting' ? onAnswer : undefined} />)
  }
  return <>{turns}</>
})

export const AgentTranscript = memo(function AgentTranscript({
  activities = [], liveText = '', liveTextOffset = 0, output = '', active = false, status, label,
}: TranscriptProps) {
  const id = useId()
  const [expanded, setExpanded] = useState<boolean>()
  let text = liveText
  let start = liveTextOffset
  if (liveTextOffset > 0 && liveText && output.endsWith(liveText)) {
    text = output
    start += liveText.length - output.length
  } else if (output.startsWith(liveText)) {
    text = output
  }

  const steps: ReactNode[] = []
  let cursor = 0
  let calls = 0
  let failures = 0
  let hasRunningTool = false
  let hasCommentary = false
  function addCommentary(content: string) {
    if (!content.trim()) return
    hasCommentary = true
    steps.push(<AgentMarkdown key={'text-' + cursor} text={content} />)
  }
  for (const [index, entry] of activities.entries()) {
    if (!entry.tool && !entry.summary && transientPhases.has(entry.message)) continue
    const offset = Math.max(cursor, Math.min(text.length, (entry.textOffset ?? start) - start))
    if (offset > cursor) addCommentary(text.slice(cursor, offset))
    cursor = offset
    if (entry.tool) {
      calls++
      if (entry.tool.state === 'running') hasRunningTool = true
      if (entry.tool.state === 'failed') failures++
      steps.push(<ToolRow key={entry.tool.id} tool={entry.tool} message={entry.message} at={entry.at} active={active} status={status} />)
    } else if (entry.summary) {
      steps.push(<div className="agent-summary" key={'summary-' + index}><Sparkles size={13} aria-hidden="true" /><AgentMarkdown text={entry.summary} streaming={active} /></div>)
    } else {
      steps.push(<div className="agent-note" key={'event-' + index}><CircleSmall size={13} aria-hidden="true" />{entry.message}</div>)
    }
  }
  let answer = text.slice(cursor)
  if (output && !text.trimEnd().endsWith(output.trimEnd())) {
    if (!output.trimStart().startsWith(answer.trimStart())) addCommentary(answer)
    answer = output
  }
  const hasAnswer = !!answer.trim()
  const open = expanded ?? (active || hasCommentary || !hasAnswer || failures > 0 || status === 'failed' || status === 'cancelled')
  const last = activities.at(-1)
  const phase = last && !last.tool && transientPhases.has(last.message) &&
    (last.textOffset ?? start) >= start + text.length ? last.message : undefined
  return <div className="agent-transcript">
    {steps.length > 0 && <div className="agent-process">
      <button type="button" className="agent-process-toggle" aria-expanded={open} aria-controls={id}
        aria-label={label + t('的执行过程', ' execution details')} onClick={() => setExpanded(!open)}>
        <Activity size={15} aria-hidden="true" /><strong>{t('执行过程', 'Execution details')}</strong>
        {calls > 0 && <span>{t(`工具执行 ${calls} 次`, `${calls} tool ${calls === 1 ? 'call' : 'calls'}`)}</span>}
        {failures > 0 && <span className="agent-failures">{t(`${failures} 次失败`, `${failures} ${failures === 1 ? 'failure' : 'failures'}`)}</span>}
        <ChevronRight size={13} aria-hidden="true" className="agent-chevron" />
      </button>
      <div className="agent-process-body" id={id} hidden={!open} onToggle={event => {
        if (event.target instanceof HTMLDetailsElement && event.target.open) setExpanded(true)
      }}>{steps}</div>
    </div>}
    {activities.some(({ tool }) => tool?.state === 'failed' && tool.errorDetail === '本机 PowerShell 已关闭。[打开权限设置](#settings/permissions)') && !answer.includes('#settings/permissions') &&
      <p>{t('本机 PowerShell 已关闭。', 'Local PowerShell is disabled. ')}<a href="#settings/permissions" aria-haspopup="dialog">{t('打开权限设置', 'Open permission settings')}</a></p>}
    {(active || hasAnswer) && <AgentMarkdown key={'answer-' + (start + cursor)} text={answer} streaming={active} />}
    {active && <div className="agent-phase" role="status" aria-hidden={hasRunningTool || undefined}>
      {!hasRunningTool && <><LoaderCircle size={13} aria-hidden="true" />{phaseLabel(phase, hasAnswer)}</>}
    </div>}
    {!active && hasAnswer && <CopyText label={t('复制回复', 'Copy response')} getText={() => output || answer} />}
  </div>
})

function phaseLabel(phase: string | undefined, hasAnswer: boolean) {
  switch (phase) {
    case '正在请求模型': return t('正在请求模型', 'Contacting model')
    case '正在分析任务': return t('正在分析任务', 'Analyzing task')
    case '正在准备工具调用': return t('正在准备工具', 'Preparing tool')
    case '正在生成回复': return t('正在生成回复', 'Generating response')
    case 'Claude Code 已就绪': return t('Claude Code 已就绪', 'Claude Code is ready')
    default: return hasAnswer ? t('正在生成回复', 'Generating response') : t('处理中', 'Processing')
  }
}
