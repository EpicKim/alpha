import { t } from './locale'
import { useEffect, useState } from 'react'
import { Terminal } from 'lucide-react'
import type { TerminalJob, TerminalLog } from '../shared/terminal'
import { Modal } from './ui'
import { api } from './workspace'
import './terminal-panel.css'


export function TerminalPanel({ chat }: { chat: string }) {
  const labels = { running: t('运行中', 'Running'), succeeded: t('已完成', 'Completed'), failed: t('失败', 'Failed'), stopped: t('已停止', 'Stopped') }
  const [open, setOpen] = useState(false)
  const [jobs, setJobs] = useState<TerminalJob[]>()
  const [selected, setSelected] = useState('')
  const [log, setLog] = useState<TerminalLog>()
  const [error, setError] = useState('')
  const [stopping, setStopping] = useState('')
  const endpoint = '/manager/chats/' + encodeURIComponent(chat) + '/terminals'
  useEffect(() => {
    if (!open) return
    let active = true
    let timer: ReturnType<typeof setTimeout>
    async function update() {
      try {
        const items = await api<TerminalJob[]>(endpoint)
        if (!active) return
        setJobs(items)
        const id = items.find(job => job.id === selected)?.id ?? items[0]?.id
        const next = id ? await api<TerminalLog>(endpoint + '/' + id) : undefined
        if (active) { setLog(next); setError('') }
      } catch (err) { if (active) setError((err as Error).message) }
      finally { if (active) timer = setTimeout(update, 1500) }
    }
    void update()
    return () => { active = false; clearTimeout(timer) }
  }, [endpoint, open, selected])

  async function stop(id: string) {
    setStopping(id)
    try {
      const next = await api<TerminalLog>(endpoint + '/' + id + '/stop', 'POST', {})
      setLog(next)
      setJobs(items => items?.map(job => job.id === id ? next : job))
    } catch (err) { setError((err as Error).message) }
    finally { setStopping('') }
  }

  return <>
    <button className="btn" type="button" onClick={() => setOpen(true)} aria-label={t('后台终端', 'Background terminal')} title={t('后台终端', 'Background terminal')}><Terminal size={16} /></button>
    {open && <Modal title={t('后台终端', 'Background terminal')} onClose={() => setOpen(false)} wide>
      <div className="fields terminal-panel">
        {error && <p role="alert" className="form-error">{error}</p>}
        {jobs?.length ? <>
          <label>{t('任务', 'Task')}<select value={selected || jobs[0].id} onChange={event => { setSelected(event.target.value); setLog(undefined) }}>
            {jobs.map(job => <option key={job.id} value={job.id}>{labels[job.state]} · {job.command}</option>)}
          </select></label>
          {log && <><small className="terminal-path">{log.cwd}</small><code className="terminal-command">{log.command}</code>
            <pre aria-label={t('终端日志', 'Terminal log')}>{(log.truncated ? t('［较早输出已省略］\n', '[Earlier output omitted]\n') : '') + (log.output || t('暂无输出', 'No output yet'))}</pre>
            <div className="terminal-actions"><small data-state={log.state}>{labels[log.state]}{log.exitCode !== undefined && t(' · 退出码 ', ' · exit code ') + log.exitCode}</small>
              {log.state === 'running' && <button type="button" className="btn" disabled={!!stopping} onClick={() => void stop(log.id)}>{t('停止任务', 'Stop task')}</button>}
            </div></>}
        </> : !error && <div className="terminal-empty" role="status"><Terminal size={22} aria-hidden="true" /><span>{jobs ? t('此对话暂无后台任务', 'No background tasks in this chat') : t('正在读取…', 'Loading…')}</span></div>}
      </div>
    </Modal>}
  </>
}
