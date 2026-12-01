import { t } from './locale'
import { createContext, useContext, useState, type CSSProperties, type ReactNode } from 'react'
import type { SubagentOwner, SubagentRun } from '../shared/types'
import { AgentTranscript } from './AgentTranscript'
import { Modal, Status, statusNames, timeLabel } from './ui'

const OpenSubagent = createContext<((id: string) => void) | undefined>(undefined)

function displayName(agent: SubagentRun, owner: SubagentOwner) {
  return agent.agentAddress?.split('/').filter(Boolean).pop() || `subagent ${(owner.subagents?.indexOf(agent) ?? 0) + 1}`
}

export function SubagentView({ owners, children }: { owners: SubagentOwner[]; children: ReactNode }) {
  const [id, select] = useState('')
  const owner = id ? owners.find(item => item.subagents?.some(agent => agent.subagentId === id && agent.status === 'running')) : undefined
  const agent = owner?.subagents?.find(item => item.subagentId === id)
  return <OpenSubagent.Provider value={select}>{children}
    {owner && agent && <Modal title={displayName(agent, owner)} onClose={() => select('')} wide>
      <section className="helper-record">
        <header><Status status={agent.status} /> <time dateTime={agent.startedAt}>{timeLabel(agent.startedAt)}</time>
          {agent.iteration && <small>{t(`第 ${agent.iteration} 轮`, `Round ${agent.iteration}`)}</small>}{agent.attempt && <small>{t(`第 ${agent.attempt} 次执行`, `Attempt ${agent.attempt}`)}</small>}</header>
        <h3>{agent.task}</h3>
        <AgentTranscript key={id} {...agent} active label="subagent" />
      </section>
    </Modal>}
  </OpenSubagent.Provider>
}

export function SubagentDots({ owner, label }: { owner: SubagentOwner; label: string }) {
  const open = useContext(OpenSubagent)
  const agents = owner.subagents ?? []
  if (!agents.some(agent => agent.status === 'running')) return null
  return <span className="helper-dots">{agents.map((agent, i) => {
    if (agent.status !== 'running') return null
    const name = displayName(agent, owner)
    // Space siblings around the color wheel; keep their colors when a sibling finishes.
    const seed = agents[0].subagentId.split('').reduce((hash, char) => (hash * 31 + char.charCodeAt(0)) >>> 0, 0)
    const color = `hsl(${(seed % 360 + i * 137.508) % 360} 65% 47%)`
    const title = t(`${label}的 ${name} · ${statusNames.running} · ${agent.task}`, `${label}’s ${name} · ${statusNames.running} · ${agent.task}`)
    return <button key={agent.subagentId} type="button" className="helper-dot running"
      style={{ '--helper-color': color } as CSSProperties} aria-label={title} title={name} aria-haspopup="dialog" onClick={event => { event.preventDefault(); open?.(agent.subagentId) }} />
  })}</span>
}
