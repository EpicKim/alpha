import { t } from './locale'
import { useId, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Check, ChevronDown, Cpu } from 'lucide-react'
import type { ReasoningEffort } from '../shared/types'
import { effortNames, Modal } from './ui'
import './model-picker.css'

type ModelOption = { value: string; label: string; source?: string; disabled?: boolean }

type Props = {
  title: string
  disabled?: boolean
  options: ModelOption[]
  model: string
  levels: ReasoningEffort[]
  effort?: ReasoningEffort
  defaultLabel?: string
  onModel: (value: string) => void
  onEffort: (value?: ReasoningEffort) => void
}

export function ModelPicker({ title, disabled, options, model, levels, effort, defaultLabel = t('默认', 'Default'), onModel, onEffort }: Props) {
  const [open, setOpen] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  function close() {
    setOpen(false)
    requestAnimationFrame(() => trigger.current?.focus())
  }
  const group = useId()
  const selected = options.find(option => option.value === model)
  const label = selected?.label ?? t('默认模型', 'Default model')
  const strength = effort ? effortNames[effort] : defaultLabel
  const summary = [selected?.source, label, levels.length ? strength : undefined].filter(Boolean).join(' · ')
  return <>
    <button ref={trigger} disabled={disabled} type="button" className="btn model-trigger" aria-haspopup="dialog" aria-expanded={open}
      aria-label={`${title}，${summary}`} title={summary} onClick={() => setOpen(true)}>
      <Cpu size={15} /><strong>{label}</strong>{!!levels.length && <small>{strength}</small>}<ChevronDown size={12} />
    </button>
    {open && createPortal(<Modal title={title} onClose={close}>
      <div className="model-sheet">
        <div className="model-list" role="radiogroup" aria-label={t('模型', 'Model')}>
          {options.map(option => <label key={option.value} className="model-row">
            <input type="radio" name={group} value={option.value} checked={model === option.value}
              disabled={option.disabled} onChange={() => onModel(option.value)} />
            <span>{option.label}{option.source && <small>{option.source}</small>}</span>
            {model === option.value && <Check size={16} aria-hidden="true" />}
          </label>)}
        </div>
        <fieldset className="model-levels"><legend>{t('推理强度', 'Reasoning')}</legend>
          {levels.length ? <div className="model-segments">
            {([undefined, ...levels]).map(level => <label key={level ?? ''}>
              <input type="radio" name={group + '-effort'} value={level ?? ''} checked={level === effort}
                onChange={() => onEffort(level)} />{level ? effortNames[level] : defaultLabel}
            </label>)}
          </div> : <small>{t('无可调强度', 'No adjustable levels')}</small>}
        </fieldset>
      </div>
    </Modal>, document.body)}
  </>
}
