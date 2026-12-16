import { useId, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { FileCode2, FilePlus2, Paperclip, Trash2 } from 'lucide-react'
import { changeScriptType, scriptReference, scriptType, scriptTypes, validScriptName, type ScheduleScript } from '../shared/schedule'
import { t } from './locale'
import { Modal } from './ui'
import { completeMention, displayPrompt, editPrompt, mentionOptions, renameScript } from './schedule-mentions'

const extensions = scriptTypes.map(type => type.extension).join(', ')
const unsupported = () => t(`脚本仅支持 ${extensions}。`, `Supported script types: ${extensions}.`)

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
    const next = completeMention(value, options.start, caret, name)
    setPrompt(editPrompt(prompt, next.text, next.caret, scripts))
    setCaret(null)
    requestAnimationFrame(() => input.current?.setSelectionRange(next.caret, next.caret))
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
        <FileCode2 size={15} /><span>{name}</span><small>{scriptType(name)?.command}</small>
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
  const [type, setType] = useState<typeof scriptTypes[number]>(scriptTypes[0])
  const [original, setOriginal] = useState<ScheduleScript>()
  const [error, setError] = useState('')
  const create = t('新建脚本', 'New script')
  const attach = t('导入脚本', 'Import script')
  function edit(script: ScheduleScript, existing?: ScheduleScript) {
    setError('')
    setType(scriptType(script.name) ?? scriptTypes[0])
    setOriginal(existing)
    setDraft(script)
  }
  async function load(source: File) {
    if (!scriptType(source.name)) return setError(unsupported())
    try {
      if (source.size > 1024 * 1024) throw new Error()
      const content = new TextDecoder('utf-8', { fatal: true }).decode(await source.arrayBuffer())
      if (content.includes('\0')) throw new Error()
      edit({ name: source.name, content })
    } catch { setError(t('请选择 1 MB 以内的 UTF-8 文本文件。', 'Choose a UTF-8 text file up to 1 MB.')) }
  }
  function close() { setDraft(undefined); setError('') }
  function apply(script: ScheduleScript) {
    const filename = script.name.trim()
    const name = filename.includes('.') ? filename : filename + type.extension
    if (!scriptType(name)) return setError(unsupported())
    if (!validScriptName(name))
      return setError(t('请输入有效的脚本文件名。', 'Enter a valid script filename.'))
    if (scripts.some(item => item !== original && item.name.normalize().toLowerCase() === name.normalize().toLowerCase()))
      return setError(t('已有同名脚本。', 'This filename is already in use.'))
    const next = { ...script, name }
    const updated = original ? scripts.map(item => item === original ? next : item) : [...scripts, next]
    setScripts(updated)
    if (original && original.name !== name) setPrompt(renameScript(prompt, original.name, name))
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
      <input style={{ display: 'none' }} ref={file} type="file" accept={extensions} onChange={e => {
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
          <div className="schedule-script-name">
            <label>{t('脚本文件名', 'Script filename')}<input autoFocus required placeholder={'script' + type.extension} value={draft.name} maxLength={100}
              onChange={e => {
                const name = e.target.value
                setDraft({ ...draft, name })
                setType(scriptType(name.trim()) ?? type)
                setError('')
              }} /></label>
            <div className="segmented" role="group" aria-label={t('脚本类型', 'Script type')}>
              {scriptTypes.map(item => <button key={item.extension} type="button" title={item.label} aria-pressed={type === item}
                className={type === item ? 'selected' : ''} onClick={() => {
                  setType(item)
                  setDraft({ ...draft, name: changeScriptType(draft.name, item) })
                  setError('')
                }}>{item.extension}</button>)}
            </div>
          </div>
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
