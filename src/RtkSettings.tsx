import { useEffect, useState } from 'react'
import type { RtkStatus } from '../shared/rtk'
import { t } from './locale'
import { api } from './workspace'

const url = '/manager/dependencies/rtk'
type Action = 'install' | 'update' | 'enable' | 'disable'

export function RtkSettings() {
  const [status, setStatus] = useState<RtkStatus>()
  const [busy, setBusy] = useState<Action>()
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [revision, refresh] = useState(0)
  useEffect(() => {
    let active = true
    setError('')
    setNotice('')
    setStatus(undefined)
    void api<RtkStatus>(url).then(value => { if (active) setStatus(value) })
      .catch(err => { if (active) setError(err.message) })
    return () => { active = false }
  }, [revision])

  async function change(action: Action) {
    setBusy(action)
    setError('')
    setNotice('')
    try {
      const next = await api<RtkStatus>(url, 'POST', { action })
      setStatus(next)
      if (action === 'update' && next.version === status?.version) setNotice(t('已是当前渠道的最新版本', 'Up to date for this channel'))
    } catch (err) { setError((err as Error).message) }
    finally { setBusy(undefined) }
  }

  const installed = !!(status?.version || status?.problem)
  const issue = error || status?.problem
  const label = busy === 'install' ? t('正在安装…', 'Installing…') : busy === 'update' ? t('正在更新…', 'Updating…')
    : notice || (status?.version ? [status.version, status.channel].filter(Boolean).join(' · ')
      : status?.problem ? t('检测失败', 'Check failed') : status ? t('未安装', 'Not installed') : error ? '' : t('正在检测…', 'Checking…'))
  return <section className="surface rtk-settings" aria-label="RTK">
    <header className="panel-heading"><h2>RTK</h2><span className="settings-meta" role="status">{label}</span></header>
    <div className="commit-option"><span>{t('压缩终端输出', 'Compress terminal output')}</span>
      <div className="computer-use-state">
        {status && (status.channel || !installed) && <button type="button" className="btn compact" disabled={!!busy}
          onClick={() => void change(installed ? 'update' : 'install')}>{installed ? t('更新', 'Update') : t('安装', 'Install')}</button>}
        <button type="button" className="skill-switch" role="switch" aria-label={t('启用 RTK', 'Enable RTK')} aria-checked={!!status?.enabled}
          disabled={(!status?.version && !status?.enabled) || !!busy} onClick={() => void change(status?.enabled ? 'disable' : 'enable')}><span className="skill-track" aria-hidden="true" /></button>
      </div>
    </div>
    {installed && !status?.channel && <p className="settings-meta">{t('请通过原安装渠道更新。', 'Update through the original installation channel.')}</p>}
    {issue && <p className="form-error" role="alert">{issue} <button type="button" className="btn compact" disabled={!!busy} onClick={() => refresh(n => n + 1)}>{t('重新检测', 'Check again')}</button></p>}
  </section>
}
