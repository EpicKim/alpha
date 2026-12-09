import { t } from './locale'
import { useEffect, useState } from 'react'
import type { AccessGrant } from '../shared/file-access'
import { api } from './workspace'
import { permissionText } from './permission-text'

type ListedGrant = Pick<AccessGrant, 'id' | 'operation' | 'directory' | 'command' | 'background' | 'sandboxPermissions'>
const endpoint = '/manager/settings/permissions/grants'

function permissionLabel(grant: ListedGrant) {
  switch (grant.operation) {
    case 'desktop_access': return t('桌面应用 · 所有对话', 'Desktop app · All chats')
    case 'read_file': return t('读取目录', 'Read directory')
    case 'write_file': return t('写入目录', 'Write to directory')
    case 'run_terminal':
      if (grant.sandboxPermissions) return t('沙箱外命令', 'Command outside sandbox')
      return grant.background ? t('后台命令', 'Background command') : t('终端命令', 'Terminal command')
  }
}

export function GrantedAccess() {
  const [items, setItems] = useState<ListedGrant[]>()
  const [error, setError] = useState('')
  const [refresh, setRefresh] = useState(0)
  const [busy, setBusy] = useState(true)
  useEffect(() => {
    let active = true
    void api<ListedGrant[]>(endpoint).then(grants => {
      if (active) { setItems(grants); setError('') }
    }).catch(err => { if (active) setError(err.message) }).finally(() => { if (active) setBusy(false) })
    return () => { active = false }
  }, [refresh])
  async function revoke(id: string) {
    if (busy) return
    setBusy(true)
    try {
      await api(endpoint, 'DELETE', { id })
      setItems(prev => prev?.filter(grant => grant.id !== id))
      setError('')
    } catch (err) { setError((err as Error).message) }
    finally { setBusy(false) }
  }
  return <>
    <header className="panel-heading"><h2>{t('已记住的授权', 'Saved permissions')}</h2><button className="btn compact" disabled={busy} onClick={() => { setBusy(true); setRefresh(n => n + 1) }}>{t('刷新', 'Refresh')}</button></header>
    <div className="grant-list">
      {error && <p className="form-error" role="alert">{error}</p>}
      {items?.length ? items.map(grant => <div className="grant-row" key={grant.id}>
        <div>
          <strong dir="ltr" style={{ whiteSpace: 'pre-wrap' }}>{permissionText(grant.directory)}</strong>
          <small>{permissionLabel(grant)}</small>
          {grant.command && <code dir="ltr">{permissionText(grant.command)}</code>}
        </div>
        <button className="btn compact" disabled={busy} onClick={() => void revoke(grant.id)}>{t('撤销', 'Revoke')}</button>
      </div>) : !error && <small>{items ? t('暂无授权', 'No saved permissions') : t('正在读取…', 'Loading…')}</small>}
    </div>
  </>
}
