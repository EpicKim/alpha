import { t } from './locale'
import { useState } from 'react'
import {
  ChevronRight,
  Clock3,
  Layers3,
  Plus,
  Search,
  Trash2,
  Workflow as FlowIcon,
  X,
} from 'lucide-react'
import type { Run, Workflow } from '../shared/types'
import type { AnswerRun } from './RunQuestions'
import { AgentMarkdown } from './AgentMarkdown'
import { SubagentDots, SubagentView } from './Subagents'
import { WorkflowSubagentTranscript } from './AgentTranscript'
import { workflowSubagentAlias } from '../shared/agent-alias'
import { AgentBadge, Modal, Status, NodeSettings, timeLabel } from './ui'
import './library.css'

function WorkflowPreview({ workflow }: { workflow: Workflow }) {
  if (!workflow.subagents.length) return <FlowIcon size={28} strokeWidth={1.5} />
  const width = 176
  const height = 86
  const subagents = new Map(workflow.subagents.map(node => [node.id, node.position]))
  const xs = workflow.subagents.map(node => node.position.x)
  const ys = workflow.subagents.map(node => node.position.y)
  const left = Math.min(...xs)
  const top = Math.min(...ys)
  const graphWidth = Math.max(540, Math.max(...xs) - left + width)
  const graphHeight = Math.max(204, Math.max(...ys) - top + height)
  const centerX = (left + Math.max(...xs) + width) / 2
  const centerY = (top + Math.max(...ys) + height) / 2
  return (
    <svg className="library-preview-graph" viewBox={`${centerX - graphWidth / 2} ${centerY - graphHeight / 2} ${graphWidth} ${graphHeight}`} aria-hidden="true">
      {workflow.edges.map(edge => {
        const from = subagents.get(edge.source)
        const to = subagents.get(edge.target)
        if (!from || !to) return null
        const mid = (from.x + width + to.x) / 2
        return <path key={edge.id} d={`M ${from.x + width} ${from.y + height / 2} C ${mid} ${from.y + height / 2} ${mid} ${to.y + height / 2} ${to.x} ${to.y + height / 2}`} />
      })}
      {workflow.subagents.map(node => (
        <g key={node.id} transform={`translate(${node.position.x} ${node.position.y})`}>
          <rect width={width} height={height} rx="16" />
          <rect className="library-preview-title" x="19" y="24" width="86" height="10" rx="5" />
          <rect className="library-preview-line" x="19" y="50" width="126" height="8" rx="4" />
        </g>
      ))}
    </svg>
  )
}

export function Library({
  workflows,
  search,
  onSearch,
  open,
  create,
  onDelete,
}: {
  workflows: Workflow[]
  search: string
  onSearch: (search: string) => void
  open: (id: string) => void
  create: () => void
  onDelete: (workflow: Workflow) => void
}) {
  const filtered = workflows.filter((w) =>
    (w.name + w.description).toLowerCase().includes(search.trim().toLowerCase()),
  )
  return (
    <>
          <div className="library-tools">
            <label className="search">
              <Search size={16} />
              <input
                aria-label={t('搜索工作流', 'Search workflows')}
                placeholder={t('搜索工作流', 'Search workflows')}
                value={search}
                onChange={(e) => onSearch(e.target.value)}
              />
              {search && <button type="button" aria-label={t('清空搜索', 'Clear search')} onClick={() => onSearch('')}><X size={14} /></button>}
            </label>
            <button className="btn primary" onClick={create}>
              <Plus size={16} />
              {t('新建工作流', 'New workflow')}
            </button>
          </div>
          {filtered.length ? (
            <div className="library-grid">
              {filtered.map((w) => (
                <article className="library-item" key={w.id}>
                  <button className="library-card" onClick={() => open(w.id)} aria-label={t('打开工作流 ', 'Open workflow ') + w.name}>
                    <span className="library-preview" aria-hidden="true">
                      <WorkflowPreview workflow={w} />
                    </span>
                    <h2 title={w.name}>{w.name}</h2>
                    {w.description && <p title={w.description}>{w.description}</p>}
                    <span className="library-card-meta">
                      <span>
                        <Layers3 size={14} />
                        {t(`${w.subagents.length} 个 subagent`, `${w.subagents.length} ${w.subagents.length === 1 ? 'subagent' : 'subagents'}`)}
                      </span>
                      <ChevronRight size={15} />
                    </span>
                  </button>
                  <button className="library-delete" aria-label={t('删除工作流 ', 'Delete workflow ') + w.name} title={t('删除工作流', 'Delete workflow')} onClick={() => onDelete(w)}>
                    <Trash2 size={15} />
                  </button>
                </article>
              ))}
            </div>
          ) : (
            <div className="surface empty-panel library-empty">
              <span className="empty-icon">{workflows.length ? <Search size={22} /> : <FlowIcon size={22} />}</span>
              <h2>{workflows.length ? t('没有匹配的工作流', 'No matching workflows') : t('还没有工作流', 'No workflows yet')}</h2>
            </div>
          )}
    </>
  )
}

export { AgentsPage } from './ProvidersPage'

export function RunDetails({
  run,
  onClose,
  cancel,
  answer,
}: {
  run: Run
  onClose: () => void
  cancel: () => Promise<void>
  answer: AnswerRun
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  return (
    <Modal title={t('运行详情', 'Run details')} wide onClose={onClose}>
      <SubagentView owners={run.subagents}>
      <div className="run-detail">
        <div className="run-detail-title">
          <h3>{run.workflowName}</h3>
          <Status status={run.status} />
        </div>
        <p className="muted small-text">
          <Clock3 size={14} /> {timeLabel(run.startedAt)} · {t(`${run.subagents.length} 个 subagent`, `${run.subagents.length} ${run.subagents.length === 1 ? 'subagent' : 'subagents'}`)}
        </p>
        {run.report?.trim() && <section className="run-manager-report">
          <h4>{t('主 Agent 汇报', 'Lead agent report')}</h4>
          <AgentMarkdown text={run.report} />
        </section>}
        {run.input && (
          <details className="run-input">
            <summary>{t('运行输入', 'Run input')}</summary>
            <pre>{run.input}</pre>
          </details>
        )}
        {run.directory && (
          <details className="run-input">
            <summary>{t('本次运行的文件目录', 'Working directory')}</summary>
            <pre>{run.directory}</pre>
          </details>
        )}
        <div className="detail-subagents">
          {run.subagents.map((node) => (
            <details key={node.subagentId} open={['running', 'failed', 'waiting'].includes(node.status) || undefined}>
              <summary>
                <span className="run-node-info">
                  <strong>{workflowSubagentAlias(node)}</strong>
                  <AgentBadge id={node.historicalAgent ?? node.agent} /><SubagentDots owner={node} label={workflowSubagentAlias(node)} />
                  <NodeSettings node={node} />
                </span>
                <Status status={node.status} />
              </summary>
              <div className="run-node-output">
                <WorkflowSubagentTranscript node={node} label={workflowSubagentAlias(node)} onAnswer={(id, value) => answer(run.id, id, value)} />
                {node.error && <p className="form-error">{node.error}</p>}
                {!node.error && !node.output && !node.liveText && !node.activities?.length && !node.questions?.length && node.status !== 'running' && <p className="muted">{t('暂无输出', 'No output yet')}</p>}
              </div>
            </details>
          ))}
        </div>
        {error && <p className="form-error">{error}</p>}
      </div>
      <div className="form-actions">
        <span className="spacer" />
        {['running', 'queued', 'waiting'].includes(run.status) && (
          <button
            className="btn"
            disabled={busy}
            onClick={async () => {
              setBusy(true)
              try {
                await cancel()
              } catch (e) {
                setError((e as Error).message)
              } finally {
                setBusy(false)
              }
            }}
          >
            {t('取消运行', 'Cancel run')}
          </button>
        )}
        <button className="btn primary" onClick={onClose}>
          {t('完成', 'Done')}
        </button>
      </div>
      </SubagentView>
    </Modal>
  )
}
