import { useEffect, useRef, useState } from 'react'
import { Check, Workflow as FlowIcon, X } from 'lucide-react'
import type { Workflow } from '../shared/types'
import { t } from './locale'
import { api } from './workspace'
import { skillMatches, type SkillOption } from './skillMatches'

interface Props {
  workspacePath: string
  workflows: Workflow[]
  workflowId?: string
  onWorkflow: (id?: string) => void
  value: string
  onChange: (value: string) => void
  onFiles: (files: File[]) => void
  disabled: boolean
  locked: boolean
  placeholder: string
}

export function WorkflowMentionInput({ workspacePath, workflows, workflowId, onWorkflow, value, onChange, onFiles, disabled, locked, placeholder }: Props) {
  const input = useRef<HTMLTextAreaElement>(null)
  const [caret, setCaret] = useState<number | null>(null)
  const [index, setIndex] = useState(0)
  const prefix = disabled || caret === null ? '' : value.slice(0, caret)
  const slash = /(?:^|\s)\/([^\s/@]*)$/u.exec(prefix)
  const skillOpen = !!slash
  const start = slash ? prefix.length - slash[1].length - 1 : prefix.lastIndexOf('@')
  const query = prefix.slice(start + 1)
  const open = skillOpen || (!locked && start >= 0 && !/[\w.+-]/.test(prefix.charAt(start - 1)) && !query.includes('\n'))
  const [catalog, setCatalog] = useState<{ workspace: string; items?: SkillOption[]; error?: boolean }>()
  useEffect(() => {
    if (!skillOpen) return
    let current = true
    setCatalog({ workspace: workspacePath })
    api<SkillOption[]>('/manager/skill-options?workspacePath=' + encodeURIComponent(workspacePath)).then(items => {
      if (current) setCatalog({ workspace: workspacePath, items })
    }, () => { if (current) setCatalog({ workspace: workspacePath, error: true }) })
    return () => { current = false }
  }, [workspacePath, skillOpen])
  const skills = catalog?.workspace === workspacePath ? catalog : undefined
  const matches = skillOpen ? skillMatches(skills?.items ?? [], query).map(skill => ({ ...skill, name: '/' + skill.id }))
    : open ? workflows.filter(flow => flow.name.toLowerCase().includes(query.toLowerCase())) : []
  const active = Math.min(index, matches.length - 1)
  const selected = workflows.find(flow => flow.id === workflowId)
  const listId = skillOpen ? 'mgr-skill-mentions' : 'mgr-workflow-mentions'

  function updateCaret(element: HTMLTextAreaElement) {
    setCaret(element.selectionStart === element.selectionEnd ? element.selectionStart : null)
    setIndex(0)
  }

  function choose(flow: { id: string }) {
    if (caret === null) return
    const insertion = skillOpen ? '/' + flow.id + ' ' : ''
    if (!skillOpen) onWorkflow(flow.id)
    onChange(value.slice(0, start) + insertion + value.slice(caret))
    setCaret(null)
    input.current?.focus()
    requestAnimationFrame(() => input.current?.setSelectionRange(start + insertion.length, start + insertion.length))
  }

  return <>
    {workflowId && <button type="button" className="mgr-mention-chip" disabled={locked}
      aria-label={t('移除工作流', 'Remove workflow') + ' ' + (selected?.name ?? '')}
      onClick={() => { onWorkflow(); input.current?.focus() }}>
      <span>@{selected?.name ?? t('工作流已删除', 'Workflow deleted')}</span><X size={13} />
    </button>}
    {open && <div id={listId} role="listbox" aria-label={skillOpen ? t('技能', 'Skills') : t('工作流', 'Workflows')} className={skillOpen ? "mgr-mentions mgr-skills-menu" : "mgr-mentions"}>
      {matches.map((flow, i) => <button type="button" role="option" key={flow.id} id={listId + '-' + i}
        title={skillOpen ? flow.description : undefined} onMouseMove={() => setIndex(i)} tabIndex={-1} aria-selected={active === i} onMouseDown={e => e.preventDefault()} onClick={() => choose(flow)}>
        {!skillOpen && <FlowIcon size={14} />}<span>{flow.name}</span>{!skillOpen && flow.id === workflowId && <Check size={14} />}
      </button>)}
      {!matches.length && <span className="mgr-mention-empty">{!skillOpen ? t('没有匹配的工作流', 'No matching workflows') : skills?.error ? t('技能加载失败', 'Could not load skills') : !skills?.items ? t('正在加载技能…', 'Loading skills…') : t('没有匹配的技能', 'No matching skills')}</span>}
    </div>}
    <textarea id="mgr-input" ref={input} aria-label={t('消息', 'Message')} value={value} disabled={disabled}
      aria-autocomplete="list" aria-controls={open ? listId : undefined} aria-activedescendant={active >= 0 ? listId + '-' + active : undefined}
      placeholder={placeholder} onChange={e => { onChange(e.target.value); updateCaret(e.target) }}
      onSelect={e => updateCaret(e.currentTarget)} onBlur={() => setCaret(null)}
      onPaste={e => { if (e.clipboardData.files.length) { e.preventDefault(); onFiles([...e.clipboardData.files]) } }}
      onKeyDown={e => {
        if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return
        if (open && e.key === 'Escape') { e.preventDefault(); setCaret(null); return }
        if (skillOpen && !matches.length && e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); return }
        if (matches.length && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
          e.preventDefault()
          const next = (active + (e.key === 'ArrowDown' ? 1 : -1) + matches.length) % matches.length
          setIndex(next)
          document.getElementById(listId + '-' + next)?.scrollIntoView({ block: 'nearest' })
          return
        }
        if (matches.length && (e.key === 'Enter' || e.key === 'Tab') && !e.shiftKey) {
          e.preventDefault()
          choose(matches[active])
          return
        }
        if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); e.currentTarget.form?.requestSubmit() }
      }} />
  </>
}
