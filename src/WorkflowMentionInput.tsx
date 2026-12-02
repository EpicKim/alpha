import { useEffect, useRef, useState } from 'react'
import { Check, Workflow as FlowIcon, X } from 'lucide-react'
import type { Workflow } from '../shared/types'
import { t } from './locale'
import { api } from './workspace'
import { skillMatches, type SkillOption } from './skillMatches'

interface Props {
  id: string
  label?: string
  autoFocus?: boolean
  maxLength?: number
  onEscape?: () => void
  workspacePath: string
  workflows?: Workflow[]
  workflowId?: string
  onWorkflow: (id?: string) => void
  value: string
  onChange: (value: string) => void
  onFiles?: (files: File[]) => void
  disabled: boolean
  locked: boolean
  placeholder?: string
}

function useMentionCatalog<T>(path?: string) {
  const [catalog, setCatalog] = useState<{ path: string; items?: T[]; error?: boolean }>()
  useEffect(() => {
    if (!path) return
    let current = true
    setCatalog({ path })
    api<T[]>(path).then(items => {
      if (current) setCatalog({ path, items })
    }, () => { if (current) setCatalog({ path, error: true }) })
    return () => { current = false }
  }, [path])
  return catalog?.path === path ? catalog : undefined
}

export function WorkflowMentionInput({ id, label, autoFocus, maxLength, onEscape, workspacePath, workflows, workflowId, onWorkflow, value, onChange, onFiles, disabled, locked, placeholder }: Props) {
  const input = useRef<HTMLTextAreaElement>(null)
  const [caret, setCaret] = useState<number | null>(null)
  const [index, setIndex] = useState(0)
  const prefix = disabled || caret === null ? '' : value.slice(0, caret)
  const slash = /(?:^|\s)\/([^\s/@]*)$/u.exec(prefix)
  const skillOpen = !!slash
  const start = slash ? prefix.length - slash[1].length - 1 : prefix.lastIndexOf('@')
  const query = prefix.slice(start + 1)
  const workflowMention = !locked && start >= 0 && !/[\w.+-]/.test(prefix.charAt(start - 1)) && !query.includes('\n')
  const scope = '?workspacePath=' + encodeURIComponent(workspacePath)
  const skills = useMentionCatalog<SkillOption>(skillOpen ? '/manager/skill-options' + scope : undefined)
  const historical = useMentionCatalog<Workflow>(workflows === undefined ? '/workflows' + scope : undefined)
  const flows = workflows ?? historical?.items
  const matches = skillOpen ? skillMatches(skills?.items ?? [], query).map(skill => ({ ...skill, name: '/' + skill.id }))
    : workflowMention && flows ? flows.filter(flow => flow.name.toLowerCase().includes(query.toLowerCase())) : []
  const open = skillOpen || (workflowMention && (!flows || matches.length > 0))
  const active = Math.min(index, matches.length - 1)
  const selected = flows?.find(flow => flow.id === workflowId)
  const listId = id + '-mentions'

  function emptyLabel() {
    if (skillOpen) {
      if (skills?.error) return t('技能加载失败', 'Could not load skills')
      return skills?.items ? t('没有匹配的技能', 'No matching skills') : t('正在加载技能…', 'Loading skills…')
    }
    if (historical?.error) return t('工作流加载失败', 'Could not load workflows')
    return t('正在加载工作流…', 'Loading workflows…')
  }

  function updateCaret(element: HTMLTextAreaElement) {
    setCaret(element.selectionStart === element.selectionEnd ? element.selectionStart : null)
    setIndex(0)
  }

  function choose(flow: { id: string }) {
    if (caret === null) return
    const insertion = skillOpen ? '/' + flow.id + ' ' : ''
    const next = value.slice(0, start) + insertion + value.slice(caret)
    if (maxLength !== undefined && next.length > maxLength && input.current) {
      input.current.setCustomValidity(t(`消息最多可填写 ${maxLength} 个字符。`, `Message limit: ${maxLength} characters.`))
      input.current.reportValidity()
      input.current.setCustomValidity('')
      return
    }
    if (!skillOpen) onWorkflow(flow.id)
    onChange(next)
    setCaret(null)
    input.current?.focus()
    requestAnimationFrame(() => input.current?.setSelectionRange(start + insertion.length, start + insertion.length))
  }

  return <>
    {workflowId && <button type="button" className="mgr-mention-chip" disabled={locked}
      aria-label={t('移除工作流', 'Remove workflow') + ' ' + (selected?.name ?? '')}
      onClick={() => { onWorkflow(); input.current?.focus() }}>
      <span>@{selected?.name ?? (flows ? t('工作流已删除', 'Workflow deleted') : workflowId)}</span><X size={13} />
    </button>}
    {open && <div id={listId} role="listbox" aria-label={skillOpen ? t('技能', 'Skills') : t('工作流', 'Workflows')} className={skillOpen ? "mgr-mentions mgr-skills-menu" : "mgr-mentions"}>
      {matches.map((flow, i) => <button type="button" role="option" key={flow.id} id={listId + '-' + i}
        title={skillOpen ? flow.description : undefined} onMouseMove={() => setIndex(i)} tabIndex={-1} aria-selected={active === i} onMouseDown={e => e.preventDefault()} onClick={() => choose(flow)}>
        {!skillOpen && <FlowIcon size={14} />}<span>{flow.name}</span>{!skillOpen && flow.id === workflowId && <Check size={14} />}
      </button>)}
      {!matches.length && <span className="mgr-mention-empty">{emptyLabel()}</span>}
    </div>}
    <textarea id={id} ref={input} autoFocus={autoFocus} maxLength={maxLength} aria-label={label ?? t('消息', 'Message')} value={value} disabled={disabled}
      aria-autocomplete="list" aria-controls={open ? listId : undefined} aria-activedescendant={active >= 0 ? listId + '-' + active : undefined}
      placeholder={placeholder} onChange={e => { onChange(e.target.value); updateCaret(e.target) }}
      onSelect={e => updateCaret(e.currentTarget)} onBlur={() => setCaret(null)}
      onPaste={e => { if (onFiles && e.clipboardData.files.length) { e.preventDefault(); onFiles([...e.clipboardData.files]) } }}
      onKeyDown={e => {
        if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return
        if (e.key === 'Escape') {
          if (open) { e.preventDefault(); setCaret(null) }
          else onEscape?.()
          return
        }
        if (open && !matches.length && e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); return }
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
