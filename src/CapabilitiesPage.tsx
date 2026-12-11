import { t } from './locale'
import { useEffect, useState } from 'react'
import { capabilities, type CapabilitySettings } from '../shared/capabilities'
import { api } from './workspace'
import './capabilities.css'

const endpoint = '/capabilities'
const entries = Object.entries(capabilities)

async function requestSettings(change?: { id: string; enabled: boolean }) {
  const result = await api<CapabilitySettings>(endpoint, change ? 'PUT' : 'GET', change)
  if (!Array.isArray(result?.disabled) || !result.disabled.every(id => typeof id === 'string')
    || !result.descriptions || typeof result.descriptions !== 'object')
    throw new Error(t('请重启 Alpha 服务后重试。', 'Restart the Alpha server and try again.'))
  return result
}

export function CapabilitiesPage() {
  const [settings, setSettings] = useState<CapabilitySettings>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    let active = true
    setError('')
    void requestSettings().then(result => {
      if (active) setSettings(result)
    }).catch(err => { if (active) setError(err.message) })
    return () => { active = false }
  }, [attempt])

  async function toggle(id: string, enabled: boolean) {
    setBusy(true)
    setError('')
    try {
      setSettings(await requestSettings({ id, enabled }))
    } catch (err) { setError((err as Error).message) }
    finally { setBusy(false) }
  }

  const disabled = settings?.disabled
  return <section className="surface manager-settings capability-settings" aria-labelledby="capabilities-title">
    <header className="panel-heading"><h2 id="capabilities-title">{t('能力', 'Capabilities')}</h2>
      {disabled && <span className="skill-total">{t('已启用 ', 'Enabled ')}{entries.filter(([id]) => !disabled.includes(id)).length} / {entries.length}</span>}
    </header>
    {error && <p role="alert">{error} {!disabled && <button className="btn compact" onClick={() => setAttempt(n => n + 1)}>{t('重试', 'Retry')}</button>}</p>}
    {disabled ? <ul className="skill-grid">{entries.map(([id, [zh, en]]) => <li className="skill-card" key={id}>
      <div className="capability-copy">
        <div className="capability-name"><strong>{t(zh, en)}</strong><code>{id}</code></div>
        {settings.descriptions[id] && <p>{settings.descriptions[id]}</p>}
      </div>
      <button type="button" className="skill-switch" role="switch" aria-label={t(zh, en) + ' · ' + id}
        aria-checked={!disabled.includes(id)} disabled={busy} onClick={() => void toggle(id, disabled.includes(id))}>
        <span className="skill-track" aria-hidden="true" />
      </button>
    </li>)}</ul> : !error && <p role="status">{t('正在读取…', 'Loading…')}</p>}
  </section>
}
