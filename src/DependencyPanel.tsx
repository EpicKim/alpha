import { t } from './locale'
import { useEffect, useRef, useState } from 'react'
import { Package } from 'lucide-react'
import { egoInstallChat, egoInstallRequest, egoSite, type EgoDependency } from '../shared/ego-dependency'
import type { ManagerChat, ManagerSummary } from '../shared/manager'
import { api } from './workspace'
import { Modal } from './ui'

const chatPath = '/manager/chats/' + egoInstallChat
const detectEgo = () => api<EgoDependency>('/manager/dependencies/ego-lite')
const installed = (status: EgoDependency) => status.state === 'ready' || status.state === 'setup'

function DependencyCard({ onDetected }: { onDetected: (status: EgoDependency) => void }) {
  const [status, setStatus] = useState<EgoDependency>()
  const [message, setMessage] = useState('')
  const [working, setWorking] = useState(false)
  const [command, setCommand] = useState<{ requestId?: string; revision: number }>({ revision: 0 })
  const labels = { missing: t('未安装', 'Not installed'), ready: t('已安装可用', 'Installed and ready'), setup: t('已安装 · 需要首次设置', 'Installed · Initial setup required'), error: t('检测失败', 'Check failed') }
  const locked = useRef(true)
  useEffect(() => {
    let active = true
    let timer: ReturnType<typeof setTimeout>
    locked.current = true
    setStatus(undefined)
    setWorking(!!command.requestId)
    setMessage('')
    async function detect() {
      const result = await detectEgo()
      if (active) { setStatus(result); onDetected(result); setWorking(false); locked.current = false }
    }
    function fail(err: Error) {
      if (active) { setStatus({ state: 'error', detail: err.message }); setWorking(false); locked.current = false }
    }
    async function follow(chat: ManagerChat) {
      if (!active) return
      if (chat.status === 'pending') {
        setWorking(true)
        setMessage(chat.messages.at(-1)?.activities?.at(-1)?.message || t('alpha 正在启动安装…', 'alpha is starting the installation…'))
        timer = setTimeout(() => { void api<ManagerChat>(chatPath).then(follow).catch(fail) }, 800)
      } else {
        setMessage(chat.error || (chat.status === 'paused' ? t('安装任务已暂停，可在 alpha 对话中继续。', 'Installation paused. Resume it in the alpha chat.') : chat.messages.findLast(m => m.role === 'assistant')?.text) || '')
        await detect()
      }
    }
    async function load() {
      if (command.requestId) {
        await follow(await api<ManagerChat>(chatPath + '/messages', 'POST', { requestId: command.requestId, text: egoInstallRequest }))
      } else {
        const chats = await api<ManagerSummary[]>('/manager/chats')
        if (chats.some(chat => chat.id === egoInstallChat)) await follow(await api<ManagerChat>(chatPath))
        else if (active) await detect()
      }
    }
    void load().catch(fail)
    return () => { active = false; clearTimeout(timer) }
  }, [command, onDetected])
  function run(install: boolean) {
    if (locked.current) return
    locked.current = true
    const requestId = install ? crypto.randomUUID() : undefined
    setCommand(previous => ({ requestId, revision: previous.revision + 1 }))
  }
  return <section className="dependency-card" aria-label="Ego Lite">
    <header className="panel-heading"><h2>Ego Lite</h2><span className="dependency-status" role="status">{working ? t('安装任务进行中', 'Installation in progress') : status ? labels[status.state] : t('正在检测…', 'Checking…')}</span></header>
    <div className="fields dependency-details" aria-live="polite">
      {status?.detail && <p>{status.detail}</p>}
      {message && status?.state !== 'ready' && <p>{message}</p>}
      <a href={egoSite} target="_blank" rel="noreferrer">{t('Ego Lite 官网 ↗', 'Ego Lite website ↗')}</a>
    </div>
    <div className="form-actions"><button className="btn" disabled={!status || working} onClick={() => run(false)}>{t('重新检测', 'Check again')}</button>
      {status?.state === 'missing' && <button className="btn primary" disabled={working} onClick={() => run(true)}>{t('安装', 'Install')}</button>}
    </div>
  </section>
}

export function DependencyPanel() {
  const [open, setOpen] = useState(false)
  const [status, setStatus] = useState<EgoDependency>()
  useEffect(() => {
    if (open) return
    let active = true
    void detectEgo().then(result => { if (active) setStatus(result) }).catch((err: Error) => {
      if (active) setStatus({ state: 'error', detail: err.message })
    })
    return () => { active = false }
  }, [open])
  if (!status || installed(status)) return null
  return <><button type="button" className="btn" title={t('依赖', 'Dependencies')} aria-label={t('依赖', 'Dependencies')} aria-haspopup="dialog" onClick={() => setOpen(true)}><Package size={17} aria-hidden="true" /></button>
    {open && <Modal title={t('依赖', 'Dependencies')} onClose={() => setOpen(false)}><DependencyCard onDetected={setStatus} /></Modal>}
  </>
}
