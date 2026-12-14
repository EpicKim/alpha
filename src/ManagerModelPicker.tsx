import { t } from './locale'
import { useEffect, useState } from 'react'
import { ModelPicker } from './ModelPicker'
import { resolveManagerChoice, type ManagerChoice, type ManagerModels } from '../shared/manager-models'
import { api } from './workspace'
import { clearDraftSelection, draftSelection, pendingSelection, restoreSelections, saveSelection } from './manager-choice-writes'

export function useChatModelChoice(id: string, draft: boolean, workspacePath: string, saved?: ManagerChoice, modelsVersion?: unknown) {
  const [catalog, setCatalog] = useState<ManagerModels>()
  const [initialSelection] = useState(pendingSelection)
  const [localDraft, setLocalDraft] = useState<ManagerChoice>()
  const [pending, setPending] = useState<ManagerChoice>()
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    let active = true
    void restoreSelections().then(() => api<ManagerModels>('/manager/models' + (workspacePath ? '?workspacePath=' + encodeURIComponent(workspacePath) : ''))).then(value => {
      if (!active) return
      setCatalog(value)
      setLocalDraft(draftSelection(id))
      setError('')
    }).catch(err => { if (active) setError(err.message) })
    return () => { active = false }
  }, [attempt, id, modelsVersion, workspacePath])

  useEffect(() => { if (!draft && localDraft) clearDraftSelection(id) }, [id, draft, localDraft])
  const restoringChat = !catalog && initialSelection?.id === id && !initialSelection.draft
  const local = draft ? localDraft ?? catalog?.preferredChoice : undefined
  const choice = catalog && resolveManagerChoice(catalog, pending ?? saved ?? local ?? null)
  function change(next: ManagerChoice) {
    if (!catalog) return
    const valid = resolveManagerChoice(catalog, next)
    setPending(valid)
    return saveSelection(id, draft, valid, workspacePath).then(preferredChoice => {
      if (draft) setLocalDraft(preferredChoice)
      setCatalog({ ...catalog, preferredChoice })
      setPending(current => current === valid ? undefined : current)
      return preferredChoice
    })
  }
  return { catalog, choice, change, ready: !!catalog, restoringChat, error, retry: () => setAttempt(n => n + 1) }
}

export function ManagerModelPicker({ name, catalog, choice, change, disabled }: {
  name: string
  catalog?: ManagerModels; choice?: ManagerChoice; change: (choice: ManagerChoice) => void; disabled?: boolean
}) {
  if (!catalog?.agent || !choice) return null
  const optionValue = (m: ManagerModels['models'][number]) => m.source ? m.source + '/' + m.id : m.id
  const selected = catalog.models.find(m => m.source === choice.source && m.id === choice.model)
  return <ModelPicker disabled={disabled} title={t(`${name} 模型`, `${name} model`)} model={selected ? optionValue(selected) : ''}
    options={catalog.models.map(m => ({ value: optionValue(m), label: m.id || t('Pi 默认模型', 'Pi default model'), source: m.sourceName }))}
    levels={selected?.efforts ?? []} effort={choice.reasoningEffort}
    onModel={value => {
      const option = catalog.models.find(m => optionValue(m) === value)
      if (option) change({ ...choice, source: option.source, model: option.id })
    }} onEffort={reasoningEffort => change({ ...choice, reasoningEffort })} />
}
