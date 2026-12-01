import { t } from './locale'
import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { FileText } from 'lucide-react'
import { dismissDialog } from './dialog-motion'
import { Modal } from './ui'

async function request(workspacePath: string, content?: string) {
  const response = await fetch('/workspace-agents.json', {
    method: content === undefined ? 'POST' : 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ workspacePath, content }),
  })
  const result = await response.json()
  if (!response.ok) throw new Error(result.error || t('文件操作失败。', 'File operation failed.'))
  return result
}

function Editor({ path, close }: { path: string; close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const dismiss = () => dismissDialog(dialog.current, close)
  const [draft, setDraft] = useState<string | null>(null)
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  useEffect(() => {
    let active = true
    request(path).then(result => { if (active) setDraft(result.content) })
      .catch(error => { if (active) setError(error.message) })
    return () => { active = false }
  }, [path])
  async function save() {
    if (draft === null || saving) return
    setSaving(true)
    setError('')
    try { await request(path, draft); dismiss() }
    catch (error) { setError((error as Error).message); setSaving(false) }
  }
  return createPortal(<Modal dialogRef={dialog} title="AGENTS.md" wide onClose={() => { if (!saving) close() }}>
    <div className="fields workspace-agents-fields">
      <label htmlFor="workspace-agents-content">{path}</label>
      <textarea id="workspace-agents-content" aria-label={t('AGENTS.md 内容', 'AGENTS.md contents')} rows={14} spellCheck={false}
        disabled={draft === null || saving} value={draft ?? ''} onChange={event => setDraft(event.target.value)} />
      {draft === null && !error && <small role="status">{t('正在读取…', 'Loading…')}</small>}
    </div>
    {error && <p className="form-error" role="alert">{error}</p>}
    <div className="form-actions"><button type="button" className="btn" disabled={saving} onClick={dismiss}>{t('取消', 'Cancel')}</button>
      <button type="button" className="btn primary" disabled={draft === null || saving} onClick={save}>{saving ? t('保存中…', 'Saving…') : t('保存', 'Save')}</button></div>
  </Modal>, document.body)
}

export function WorkspaceAgentsEditor({ path, iconOnly = false }: { path: string; iconOnly?: boolean }) {
  const [open, setOpen] = useState(false)
  return <><button type="button" className={iconOnly ? 'icon-btn' : 'btn'} aria-haspopup="dialog" aria-label="AGENTS.md"
    title={path ? 'AGENTS.md' : t('选择工作区后可编辑 AGENTS.md', 'Select a workspace to edit AGENTS.md')} disabled={!path} onClick={() => setOpen(true)}><FileText size={15} aria-hidden="true" />{!iconOnly && 'AGENTS.md'}</button>
    {open && <Editor path={path} close={() => setOpen(false)} />}</>
}
