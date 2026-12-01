import { t } from './locale'
import { useEffect, useState } from 'react'
import { capabilities, capabilityRoles, supportsCapability, type CapabilityRole, type CapabilitySettings } from '../shared/capabilities'
import { api } from './workspace'
import './capabilities.css'

const endpoint = '/capabilities'

export function CapabilitiesPage() {
  const [disabled, setDisabled] = useState<CapabilitySettings>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    let active = true
    setError('')
    void api<CapabilitySettings>(endpoint).then(result => {
      if (active) setDisabled(result)
    }).catch(err => { if (active) setError(err.message) })
    return () => { active = false }
  }, [attempt])

  async function toggle(role: CapabilityRole, id: string, enabled: boolean) {
    setBusy(true)
    setError('')
    try {
      setDisabled(await api<CapabilitySettings>(endpoint, 'PUT', { role, id, enabled }))
    } catch (err) { setError((err as Error).message) }
    finally { setBusy(false) }
  }

  return <section id="capability-settings" className="surface capability-settings" aria-labelledby="capabilities-title">
    <header className="panel-heading"><h2 id="capabilities-title">{t('工具能力', 'Tool capabilities')}</h2></header>
    {error && <p role="alert">{error} {!disabled && <button className="btn compact" onClick={() => setAttempt(n => n + 1)}>{t('重试', 'Retry')}</button>}</p>}
    {disabled ? <table className="capabilities-table" aria-labelledby="capabilities-title">
      <thead><tr><th scope="col">{t('工具', 'Tool')}</th>{capabilityRoles.map(role => <th key={role} scope="col">{role}</th>)}</tr></thead>
      <tbody>{Object.keys(capabilities).map(id => <tr key={id}>
        <th scope="row"><code>{id}</code></th>
        {capabilityRoles.map(role => <td key={role}>{supportsCapability(role, id)
          ? <button type="button" className="skill-switch" role="switch" aria-label={role + ' · ' + id}
              aria-checked={!disabled[role].includes(id)} disabled={busy} onClick={() => void toggle(role, id, disabled[role].includes(id))}>
              <span className="skill-track" aria-hidden="true" />
            </button>
          : <span className="capability-unavailable">{t('不适用', 'Not applicable')}</span>}</td>)}
      </tr>)}</tbody>
    </table> : !error && <p role="status">{t('正在读取…', 'Loading…')}</p>}
  </section>
}
