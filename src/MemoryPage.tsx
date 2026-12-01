import { t } from './locale'
import { useEffect, useEffectEvent, useState } from 'react'
import { memoryLimit, memorySettingsRoute, type MemorySettings, type MemoryUpdate } from '../shared/memory-settings'
import { api, ApiError } from './workspace'

export function MemoryPage() {
  const [saved, setSaved] = useState<MemorySettings | null>(null)
  const [stale, setStale] = useState(false)
  const [loading, setLoading] = useState(true)
  const [draft, setDraft] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [saving, setSaving] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const dirty = saved !== null && saved.content !== draft
  const length = [...draft].length
  const fits = length <= memoryLimit || (saved !== null && length < [...saved.content].length)
  const canSave = dirty && fits && !saving && !stale && !loading
  const shouldLoad = useEffectEvent(() => loading || (!dirty && !saving))

  useEffect(() => {
    if (!shouldLoad()) return
    let active = true
    setLoading(true)
    setError('')
    setNotice('')
    void api<MemorySettings>(memorySettingsRoute).then(value => {
      if (active) {
        setSaved(value)
        setDraft(value.content)
        setStale(false)
      }
    }).catch(err => { if (active) setError(err.message) })
      .finally(() => { if (active) setLoading(false) })
    return () => { active = false }
  }, [attempt])

  function reload() {
    setLoading(true)
    setAttempt(n => n + 1)
  }

  async function save() {
    if (!saved || !canSave) return
    setSaving(true)
    setError('')
    setNotice('')
    try {
      const update: MemoryUpdate = { content: draft, version: saved.version }
      const next = await api<MemorySettings>(memorySettingsRoute, 'PUT', update)
      setSaved(next)
      setDraft(next.content)
      setNotice(t('记忆已保存', 'Memory saved'))
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) setStale(true)
      else setError((err as Error).message)
    } finally {
      setSaving(false)
    }
  }

  function edit(next: typeof draft) {
    setDraft(next)
    setNotice('')
    setError('')
  }

  return <form id="memory-settings" aria-label={t('记忆', 'Memory')} className="surface manager-settings" onSubmit={event => { event.preventDefault(); void save() }}>
    <header className="panel-heading"><h2><label htmlFor="memory-content">{t('记忆', 'Memory')}</label></h2>
      <span id="memory-capacity" className="settings-meta">{length} / {memoryLimit}{t(' 字符', ' characters')}</span>
    </header>
    <fieldset className="fields memory-fields" disabled={saving || loading || !saved}>
      <textarea id="memory-content" aria-describedby="memory-capacity" aria-invalid={!fits}
        rows={12} value={draft.replace(/\r\n?/g, '\n')} spellCheck={false} placeholder={t('记录跨会话共享的偏好和约定。', 'Record preferences and agreements shared across chats.')} onChange={event => {
          // Textareas expose LF even when MEMORY.md uses Windows line endings.
          const source = saved?.content ?? ''
          const newline = source.match(/\r\n|\r|\n/)?.[0] ?? '\n'
          edit(event.target.value.replace(/\n/g, newline))
        }} />
      {length > memoryLimit && <span role="alert" className="form-error">{t('记忆超出字符上限。旧内容可分次缩短并保存。', 'Memory exceeds the character limit. You can shorten and save the existing content in stages.')}</span>}
      {saved && <small className="memory-path">{t('本机文件 ', 'Local file ')}<code>{saved.path}</code></small>}
      {loading && <span role="status">{t('正在读取记忆…', 'Loading memory…')}</span>}
    </fieldset>
    {stale && <p className="form-error" role="alert">{t('文件已有更新，草稿已保留。请复制要保留的修改，再载入最新版本。', 'The file has changed. Your draft has been kept. Copy any edits you want to keep before loading the latest version.')}</p>}
    {error && <p className="form-error" role="alert">{error}</p>}
    <div className="form-actions">
      {stale && <button type="button" className="btn" disabled={loading} onClick={reload}>{t('放弃草稿并载入最新版本', 'Discard draft and load latest version')}</button>}
      {!saved && error && <button type="button" className="btn" disabled={loading} onClick={reload}>{t('重试', 'Retry')}</button>}
      {notice && <span role="status">{notice}</span>}
      <span className="spacer" />
      {saved && dirty && !stale && <button type="button" className="btn" disabled={saving || loading}
        onClick={() => edit(saved.content)}>{t('放弃修改', 'Discard changes')}</button>}
      <button type="submit" className="btn primary" disabled={!canSave}>
        {saving ? t('保存中…', 'Saving…') : t('保存', 'Save')}
      </button>
    </div>
  </form>
}
