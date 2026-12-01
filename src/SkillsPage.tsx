import { t } from './locale'
import { useEffect, useState } from 'react'
import { ChevronRight, Trash2 } from 'lucide-react'
import type { SkillSetting } from '../shared/skills'
import { Form } from './forms'
import { Modal } from './ui'
import { api } from './workspace'

const endpoint = '/manager/skills'

export function SkillsPage() {
  const [skills, setSkills] = useState<SkillSetting[]>()
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)
  const [busy, setBusy] = useState('')
  const [toggleError, setToggleError] = useState<{ id: string; message: string }>()
  const [target, setTarget] = useState<SkillSetting>()
  useEffect(() => {
    let active = true
    setError('')
    void api<SkillSetting[]>(endpoint).then(result => {
      if (active) setSkills(result)
    }).catch(err => { if (active) setError(err.message) })
    return () => { active = false }
  }, [attempt])

  async function toggle(skill: SkillSetting) {
    if (busy) return
    setBusy(skill.id)
    setToggleError(undefined)
    try {
      const saved = await api<Pick<SkillSetting, 'id' | 'enabled'>>(endpoint, 'PUT', { id: skill.id, enabled: !skill.enabled })
      setSkills(items => items?.map(item => item.id === saved.id ? { ...item, enabled: saved.enabled } : item))
    } catch (err) { setToggleError({ id: skill.id, message: (err as Error).message }) }
    finally { setBusy('') }
  }

  async function remove() {
    if (!target || busy) return
    setBusy(target.id)
    try {
      const updated = await api<SkillSetting[]>(endpoint, 'DELETE', { id: target.id, file: target.file })
      setSkills(updated)
      setToggleError(undefined)
      setTarget(undefined)
    } finally { setBusy('') }
  }
  function close() {
    if (!busy) setTarget(undefined)
  }

  return <section className="surface manager-settings manager-skills" aria-labelledby="manager-skills-title">
    <header className="panel-heading">
      <h2 id="manager-skills-title">Skills</h2>
      {skills && skills.length > 0 && <span className="skill-total">{t('已启用 ', 'Enabled ')}{skills.filter(skill => skill.enabled).length} / {skills.length}</span>}
    </header>
    {error ? <p role="alert">{error} <button className="btn compact" onClick={() => setAttempt(n => n + 1)}>{t('重试', 'Retry')}</button></p>
      : !skills ? <p role="status">{t('正在读取…', 'Loading…')}</p> : skills.length ? (
      <ul className="skill-grid">
        {skills.map(skill => <li className="skill-card" key={skill.file}>
          <div className="skill-copy">
            {skill.description ? <details>
              <summary><ChevronRight size={15} aria-hidden="true" /><h3>{skill.id}</h3></summary>
              <p>{skill.description}</p>
            </details> : <h3>{skill.id}</h3>}
            {toggleError?.id === skill.id && <p className="skill-error" role="alert">{toggleError.message}</p>}
          </div>
          <button className="skill-switch" type="button" role="switch" aria-label={t('启用 ', 'Enable ') + skill.id}
            aria-checked={skill.enabled} disabled={!!busy} onClick={() => void toggle(skill)}>
            <span>{busy === skill.id && !target ? t('保存中…', 'Saving…') : skill.enabled ? t('已启用', 'Enabled') : t('已关闭', 'Disabled')}</span>
            <span className="skill-track" aria-hidden="true" />
          </button>
          <button type="button" className="icon-btn" aria-label={t('删除 ', 'Delete ') + skill.id} title={t('删除 Skill', 'Delete skill')}
            disabled={!!busy} onClick={() => setTarget(skill)}><Trash2 size={16} /></button>
        </li>)}
      </ul>
    ) : <p>{t('未发现 Skill', 'No skills found')}</p>}
    {target && <Modal title={t(`删除「${target.id}」？`, `Delete “${target.id}”?`)} onClose={close}>
      <Form submit={t('确认删除', 'Confirm deletion')} onClose={close} onSubmit={remove}>
        <p>{target.file === target.deletePath ? t('将永久删除以下文件。', 'This file will be permanently deleted.') : t('将永久删除以下目录及其全部内容。', 'This directory and all its contents will be permanently deleted.')}</p>
        <code className="memory-path">{target.deletePath}</code>
      </Form>
    </Modal>}
  </section>
}
