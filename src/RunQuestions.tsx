import { t } from './locale'
import { useId, useRef, useState } from 'react'
import type { AgentQuestion } from '../shared/types'

export type AnswerRun = (runId: string, questionId: string, answer: string) => Promise<void>

export function AnswerForm({ alias, question, options, onAnswer, submitOnEnter = false }: {
  alias: string
  question: string
  options?: string[]
  onAnswer: (answer: string) => Promise<void>
  submitOnEnter?: boolean
}) {
  const label = useId()
  const [draft, setDraft] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const submitting = useRef(false)
  async function submit(value = draft) {
    if (!value.trim() || submitting.current) return
    submitting.current = true
    setBusy(true)
    setError('')
    try {
      await onAnswer(value.trim())
      setDraft('')
    } catch (err) {
      setError((err as Error).message)
    } finally {
      submitting.current = false
      setBusy(false)
    }
  }
  return (
    <form className="run-answer" onSubmit={event => { event.preventDefault(); void submit() }}>
      <label htmlFor={label}>
        <strong>{alias} {t('提问', 'asks')}</strong>
        <span>{question}</span>
      </label>
      {!!options?.length && <div className="run-answer-options">
        {options.map(option => <button key={option} type="button" className="btn compact" disabled={busy}
          onClick={() => void submit(option)}>{option}</button>)}
      </div>}
      <textarea id={label} placeholder={t('输入回答…', 'Enter your answer…')} value={draft} disabled={busy}
        onChange={event => setDraft(event.target.value)}
        onKeyDown={event => {
          if (submitOnEnter && event.key === 'Enter' && !event.shiftKey &&
            !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229) {
            event.preventDefault()
            event.currentTarget.form?.requestSubmit()
          }
        }}
      />
      {error && <div className="form-error" role="alert">{error}</div>}
      <div className="run-answer-actions">
        <button className="btn primary compact" disabled={busy || !draft.trim()}>
          {busy ? t('正在提交…', 'Submitting…') : t('提交回答', 'Submit answer')}
        </button>
      </div>
    </form>
  )
}

export function QuestionExchange({ item, alias, onAnswer, submitOnEnter }: {
  item: AgentQuestion
  alias: string
  onAnswer?: (id: string, answer: string) => Promise<void>
  submitOnEnter?: boolean
}) {
  if (item.answer === undefined && onAnswer) return (
    <AnswerForm alias={alias} question={item.question} options={item.options}
      submitOnEnter={submitOnEnter} onAnswer={answer => onAnswer(item.id, answer)} />
  )
  return (
    <div className="run-exchange">
      <strong>{alias} {t('提问', 'asks')}</strong><p>{item.question}</p>
      {item.answer !== undefined && <><strong>{t('你的回答', 'Your answer')}</strong><p>{item.answer}</p></>}
    </div>
  )
}
