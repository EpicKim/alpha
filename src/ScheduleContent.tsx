import { useId, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { FileCode2, FilePlus2, Paperclip, Trash2 } from 'lucide-react'
import { scriptReference, type ScheduleScript } from '../shared/schedule'
import { t } from './locale'
import { Modal } from './ui'
import { displayPrompt, editPrompt, mentionOptions } from './schedule-mentions'

function Instructions({ prompt, setPrompt, scripts }: {
  prompt: string; setPrompt: (text: string) => void; scripts: ScheduleScript[]
}) {
  const id = useId()
  const input = useRef<HTMLTextAreaElement>(null)
  const [caret, setCaret] = useState<number | null>(null)
  const [index, setIndex] = useState(0)
  const value = displayPrompt(prompt)
  const options = mentionOptions(value, caret, scripts)
  const matches = options?.matches ?? []
  const open = !!options
  const active = Math.min(index, matches.length - 1)
  function choose(name: string) {
    if (caret === null || !options) return
    const suffix = value.slice(caret)
    const mention = '@' + name + (/^\.*[\p{L}\p{N}_-]/u.test(suffix) ? ' ' : '')
    const next = options.start + mention.length
    setPrompt(editPrompt(prompt, value.slice(0, options.start) + mention + suffix, next, scripts))
    setCaret(null)
    requestAnimationFrame(() => input.current?.setSelectionRange(next, next))
  }
  return <>
    <div className="schedule-content-bar">
      <label htmlFor={id}>{t('任务内容', 'Instructions')}</label>
      {scripts.length > 0 && <small>{t('输入 @ 引用脚本', 'Type @ to mention a script')}</small>}
    </div>
    <textarea id={id} ref={input} required maxLength={65536} rows={12} value={value}
      aria-autocomplete="list" aria-controls={open ? id + '-scripts' : undefined} aria-activedescendant={open ? id + '-' + active : undefined}
      onChange={e => {
        setPrompt(editPrompt(prompt, e.target.value, e.target.selectionStart, scripts))
        setCaret(e.target.selectionStart)
        setIndex(0)
      }}
      onSelect={e => { if (e.currentTarget.selectionStart !== caret || e.currentTarget.selectionEnd !== caret) setCaret(null) }}
      onBlur={() => setCaret(null)} onKeyDown={e => {
        if (!open || e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return
        if (e.key === 'Escape') { e.preventDefault(); setCaret(null) }
        if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
          e.preventDefault()
          const next = (active + (e.key === 'ArrowUp' ? -1 : 1) + matches.length) % matches.length
          setIndex(next)
          document.getElementById(id + '-' + next)?.scrollIntoView({ block: 'nearest' })
        }
        if (!e.shiftKey && (e.key === 'Enter' || e.key === 'Tab')) {
          e.preventDefault()
          choose(matches[active].name)
        }
      }} />
    {open && <div className="schedule-suggestions"><div id={id + '-scripts'} className="mgr-mentions mgr-skills-menu" role="listbox" aria-label={t('脚本', 'Scripts')}>
      {matches.map(({ name }, i) => <button key={name} id={id + '-' + i} type="button" role="option" tabIndex={-1} aria-selected={i === active}
        onMouseMove={() => setIndex(i)} onMouseDown={e => e.preventDefault()} onClick={() => choose(name)}>
        <FileCode2 size={15} /><span>{name}</span>
      </button>)}
    </div></div>}
  </>
}

export function ScheduleContent({ prompt, setPrompt, scripts, setScripts }: {
  prompt: string; setPrompt: (text: string) => void
  scripts: ScheduleScript[]; setScripts: (scripts: ScheduleScript[]) => void
}) {
  const file = useRef<HTMLInputElement>(null)
  const [draft, setDraft] = useState<ScheduleScript>()
  const [original, setOriginal] = useState<ScheduleScript>()
  const [error, setError] = useState('')
  const create = t('新建脚本', 'New script')
  const attach = t('导入脚本', 'Import script')
  function edit(script: ScheduleScript, existing?: ScheduleScript) {
    setError('')
    setOriginal(existing)
    setDraft(script)
  }
  async function load(source: File) {
    try {
      if (source.size > 1024 * 1024) throw new Error()
      const content = new TextDecoder('utf-8', { fatal: true }).decode(await source.arrayBuffer())
      if (content.includes('\0')) throw new Error()
      edit({ name: source.name, content })
    } catch { setError(t('请选择 1 MB 以内的 UTF-8 文本文件。', 'Choose a UTF-8 text file up to 1 MB.')) }
  }
  function close() { setDraft(undefined); setError('') }
  function apply(script: ScheduleScript) {
    const name = script.name.trim()
    if (!/^[\p{L}\p{N}_-][\p{L}\p{N}_.-]{0,99}$/u.test(name) || name.endsWith('.'))
      return setError(t('请输入有效的脚本文件名。', 'Enter a valid script filename.'))
    if (scripts.some(item => item !== original && item.name.normalize().toLowerCase() === name.normalize().toLowerCase()))
      return setError(t('已有同名脚本。', 'This filename is already in use.'))
    const next = { ...script, name }
    const updated = original ? scripts.map(item => item === original ? next : item) : [...scripts, next]
    setScripts(updated)
    if (original && original.name !== name) setPrompt(prompt.replaceAll(scriptReference(original.name), () => scriptReference(name)))
    close()
  }
  function remove(script: ScheduleScript) {
    if (prompt.includes(scriptReference(script.name))) return setError(t('请先移除任务内容中的脚本引用。', 'Remove mentions of this script first.'))
    setScripts(scripts.filter(item => item !== script))
    close()
  }
  return <div className="schedule-instructions">
    <Instructions prompt={prompt} setPrompt={setPrompt} scripts={scripts} />
    <div className="schedule-content-bar schedule-script-tools">
      <span className="field-label">{t('脚本', 'Scripts')}</span>
      <button type="button" className="icon-btn" title={create} aria-label={create} onClick={() => edit({ name: '', content: '' })}><FilePlus2 size={16} /></button>
      <button type="button" className="icon-btn" title={attach} aria-label={attach} onClick={() => file.current?.click()}><Paperclip size={16} /></button>
      <input style={{ display: 'none' }} ref={file} type="file" onChange={e => {
        const source = e.target.files?.[0]
        if (source) void load(source)
        e.target.value = ''
      }} />
    </div>
    {scripts.length > 0 && <ul className="chat-attachments schedule-scripts">
      {scripts.map(script => <li key={script.name}>
        <button type="button" title={script.name} onClick={() => edit(script, script)}>
          <FileCode2 size={15} /><span className="chat-attachment-name">{script.name}</span>
        </button>
      </li>)}
    </ul>}
    {!draft && error && <small role="alert">{error}</small>}
    {draft && createPortal(<Modal wide className="schedule-script-editor" title={original ? t('编辑脚本', 'Edit script') : create} onClose={close}>
      <form onSubmit={e => { e.preventDefault(); e.stopPropagation(); apply(draft) }}>
        <div className="fields">
          <label>{t('脚本文件名', 'Script filename')}<input autoFocus required placeholder="script.mjs" value={draft.name} maxLength={100}
            onChange={e => setDraft({ ...draft, name: e.target.value })} /></label>
          <label>{t('脚本内容', 'Script contents')}<textarea required spellCheck={false} rows={16} value={draft.content}
            onChange={e => setDraft({ ...draft, content: e.target.value })} /></label>
        </div>
        {error && <p className="form-error" role="alert">{error}</p>}
        <div className="form-actions">
          {original && <button type="button" className="danger-text" onClick={() => remove(original)}><Trash2 size={15} />{t('移除脚本', 'Remove script')}</button>}
          <span className="spacer" />
          <button type="button" className="btn" onClick={close}>{t('取消', 'Cancel')}</button>
          <button type="submit" className="btn primary" disabled={!draft.name.trim() || !draft.content.trim()}>{t('完成', 'Done')}</button>
        </div>
      </form>
    </Modal>, document.body)}
  </div>
}
