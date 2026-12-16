import { useEffect, useRef, useState } from 'react'
import { Clock3, Pause, Pencil, Play, Plus, Trash2 } from 'lucide-react'
import { scheduleScope, type ScheduleView, type ScheduleSummary, type Timing } from '../shared/schedule'
import { resolveManagerChoice, type ManagerModels } from '../shared/manager-models'
import type { ManagerChat } from '../shared/manager'
import { api } from './workspace'
import { Modal } from './ui'
import { ScheduleContent } from './ScheduleContent'
import { Form } from './forms'
import { ManagerModelPicker } from './ManagerModelPicker'
import { WorkspacePicker } from './WorkspacePicker'
import { getLanguage, t } from './locale'

const weekdays = () => [t('日', 'Sun'), t('一', 'Mon'), t('二', 'Tue'), t('三', 'Wed'), t('四', 'Thu'), t('五', 'Fri'), t('六', 'Sat')]
const daily: Timing = { kind: 'weekly', time: '09:00', days: [0, 1, 2, 3, 4, 5, 6] }
function localInput(stamp: number) {
  const date = new Date(stamp)
  return new Date(stamp - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16)
}
function ScheduleEditor({ task, models, close, saved }: { task?: ScheduleView; models: ManagerModels; close: () => void; saved: (task: ScheduleSummary) => void }) {
  const [name, setName] = useState(task?.name ?? '')
  const [prompt, setPrompt] = useState(task?.prompt ?? '')
  const [scripts, setScripts] = useState(task?.scripts ?? [])
  const [path, setPath] = useState(task?.workspacePath ?? '')
  const [enabled, setEnabled] = useState(task?.enabled ?? true)
  const [rule, setRule] = useState<Timing>(task?.timing ?? daily)
  const [choice, setChoice] = useState(task?.modelChoice ?? resolveManagerChoice(models, models.preferredChoice ?? null))
  return <Modal className="schedule-editor" title={task ? t('编辑定时任务', 'Edit scheduled task') : t('添加定时任务', 'Add scheduled task')} onClose={close}>
    <Form onClose={close} submitDisabled={!models.agent || (rule.kind === 'weekly' && !rule.days.length)} onSubmit={async () => {
      saved(await api<ScheduleSummary>('/schedules' + (task ? '/' + task.id : ''), task ? 'PUT' : 'POST', {
        revision: task?.revision, name, prompt, scripts, enabled, modelChoice: choice, workspacePath: path, timing: rule,
      }))
    }}>
      <div className="schedule-settings">
        <label>{t('名称', 'Name')}<input autoFocus required maxLength={100} value={name} onChange={e => setName(e.target.value)} /></label>
        <div className="schedule-options"><WorkspacePicker workspacePaths={[]} value={path} onChange={setPath} />
          <ManagerModelPicker name={t('任务', 'Task')} catalog={models} choice={choice} change={next => setChoice(resolveManagerChoice(models, next))} />
        </div>
        <label>{t('重复', 'Repeat')}<select value={rule.kind} onChange={e => setRule(e.target.value === 'interval' ? { kind: 'interval', hours: 1, anchor: Math.ceil((Date.now() + 3600000) / 60000) * 60000 } : daily)}>
          <option value="weekly">{t('按星期', 'Weekly')}</option><option value="interval">{t('每隔几小时', 'Hourly interval')}</option>
        </select></label>
        {rule.kind === 'weekly' ? <><div className="schedule-days" role="group" aria-label={t('执行日', 'Days')}>
          {weekdays().map((label, day) => <button key={day} className={'btn compact' + (rule.days.includes(day) ? ' primary' : '')} aria-pressed={rule.days.includes(day)} type="button" onClick={() => setRule({ ...rule, days: rule.days.includes(day) ? rule.days.filter(d => d !== day) : [...rule.days, day] })}>{label}</button>)}
        </div><label>{t('本机时间', 'Local time')}<input type="time" required value={rule.time} onChange={e => setRule({ ...rule, time: e.target.value })} /></label></> : <>
          <label>{t('间隔小时', 'Hours between runs')}<input type="number" required min={1} max={8760} value={rule.hours || ''} onChange={e => setRule({ ...rule, hours: Number(e.target.value) })} /></label>
          <label>{t('起始时间', 'Start time')}<input type="datetime-local" required value={rule.anchor ? localInput(rule.anchor) : ''} onChange={e => setRule({ ...rule, anchor: new Date(e.target.value).getTime() })} /></label></>}
        <label>{t('状态', 'Status')}<select value={enabled ? 'on' : 'off'} onChange={e => setEnabled(e.target.value === 'on')}><option value="on">{t('启用', 'Enabled')}</option><option value="off">{t('暂停', 'Paused')}</option></select></label>
      </div>
      <ScheduleContent prompt={prompt} setPrompt={setPrompt} scripts={scripts} setScripts={setScripts} />
    </Form>
  </Modal>
}
type ScheduleNavigation = { openChat: (chat: ManagerChat) => Promise<void> }

function ScheduleList({ close, openChat }: ScheduleNavigation & { close: () => void }) {
  const [tasks, setTasks] = useState<ScheduleSummary[]>()
  const [models, setModels] = useState<ManagerModels>()
  const [editing, setEditing] = useState<ScheduleView | 'new'>()
  const [removing, setRemoving] = useState<ScheduleSummary>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const dialog = useRef<HTMLDialogElement>(null)
  const [modelError, setModelError] = useState('')
  useEffect(() => {
    let active = true
    api<ManagerModels>('/manager/models?workspacePath=' + encodeURIComponent(scheduleScope)).then(catalog => {
      if (active) setModels(catalog)
    }).catch(e => { if (active) setModelError(e.message) })
    return () => { active = false }
  }, [])
  useEffect(() => {
    if (editing || removing || busy) return
    let active = true
    let timer: ReturnType<typeof setTimeout>
    async function load() {
      try {
        const items = await api<ScheduleSummary[]>('/schedules')
        if (active) { setTasks(items); setError('') }
      } catch (e) { if (active) setError((e as Error).message) }
      if (active) timer = setTimeout(load, 5000)
    }
    void load()
    return () => { active = false; clearTimeout(timer) }
  }, [editing, removing, busy])
  const [actionError, setActionError] = useState('')
  async function edit(id: string) {
    setBusy(true)
    setActionError('')
    try { setEditing(await api<ScheduleView>('/schedules/' + id)) }
    catch (e) { setActionError((e as Error).message) }
    finally { setBusy(false) }
  }
  async function pause({ id, revision }: ScheduleSummary) {
    setBusy(true)
    setActionError('')
    try {
      const paused = await api<ScheduleSummary>('/schedules/' + id + '/pause', 'POST', { revision })
      setTasks(items => items?.map(item => item.id === id ? paused : item))
    } catch (e) { setActionError((e as Error).message) }
    finally { setBusy(false) }
  }
  async function runNow({ id, revision }: ScheduleSummary) {
    setBusy(true)
    setActionError('')
    try {
      // Retain the click across a lost response, including closing and reopening the sheet.
      const key = `alpha.manager.scheduleRun.${id}`
      const pending = sessionStorage.getItem(key)?.split('.')
      const requestId = pending?.[0] === revision ? pending[1] : crypto.randomUUID()
      const attempt = `${revision}.${requestId}`
      sessionStorage.setItem(key, attempt)
      const chat = await api<ManagerChat>('/schedules/' + id + '/run', 'POST', { revision, requestId })
      if (dialog.current?.matches('[open]:not([data-leaving])')) {
        await openChat(chat)
        close()
      }
      if (sessionStorage.getItem(key) === attempt) sessionStorage.removeItem(key)
    } catch (e) { setActionError((e as Error).message) }
    finally { setBusy(false) }
  }
  if (editing && models) return <ScheduleEditor models={models} task={editing === 'new' ? undefined : editing} close={() => setEditing(undefined)} saved={task => {
    setTasks(items => editing === 'new' ? [...items ?? [], task] : items?.map(item => item.id === task.id ? task : item)); setEditing(undefined)
  }} />
  if (removing) return <Modal title={t('删除定时任务', 'Delete scheduled task')} onClose={() => setRemoving(undefined)}><Form onClose={() => setRemoving(undefined)} submit={t('删除', 'Delete')} onSubmit={async () => {
    await api('/schedules/' + removing.id, 'DELETE', { revision: removing.revision }); setTasks(items => items?.filter(item => item.id !== removing.id)); setRemoving(undefined)
  }}><strong>{removing.name}</strong>
    {removing.scriptCount > 0 && <small>{t(`将同时删除 ${removing.scriptCount} 个任务脚本。`, `Also deletes ${removing.scriptCount} attached script(s).`)}</small>}
  </Form></Modal>
  return <Modal dialogRef={dialog} title={t('定时任务管理', 'Scheduled tasks')} onClose={close}>
    <div className="schedule-list">{(error || actionError || modelError) && <p role="alert">{error || actionError || modelError}</p>}
      {tasks?.map(task => <div className="schedule-row" key={task.id}><div><strong>{task.name}</strong><small>{task.nextRun ? t('下次 ', 'Next ') + new Date(task.nextRun).toLocaleString(getLanguage()) : t('已暂停', 'Paused')} · {task.modelChoice.model}{task.scriptCount > 0 && t(` · ${task.scriptCount} 个脚本`, ` · Scripts: ${task.scriptCount}`)}</small></div>
        <button className="icon-btn" disabled={busy} title={t('立即运行', 'Run now')} aria-label={t(`立即运行 ${task.name}`, `Run ${task.name} now`)} onClick={() => void runNow(task)}><Play size={15} /></button>
        {task.enabled && <button className="icon-btn" disabled={busy} aria-label={t(`暂停 ${task.name}`, `Pause ${task.name}`)} onClick={() => void pause(task)}><Pause size={15} /></button>}
        <button className="icon-btn" disabled={!models || busy} aria-label={t(`编辑 ${task.name}`, `Edit ${task.name}`)} onClick={() => void edit(task.id)}><Pencil size={15} /></button>
        <button className="icon-btn" disabled={busy} aria-label={t(`删除 ${task.name}`, `Delete ${task.name}`)} onClick={() => setRemoving(task)}><Trash2 size={15} /></button>
      </div>)}
      {!error && !tasks?.length && <p className="muted">{tasks ? t('暂无定时任务', 'No scheduled tasks') : t('正在加载…', 'Loading…')}</p>}
    </div><div className="form-actions"><button className="btn primary" disabled={!models?.agent || !tasks || busy} onClick={() => setEditing('new')}><Plus size={15} />{t('添加任务', 'Add task')}</button></div>
  </Modal>
}
export function ScheduleBall({ openChat }: ScheduleNavigation) {
  const [open, setOpen] = useState(false)
  const label = t('定时任务管理', 'Scheduled tasks')
  return <><button className="schedule-ball" type="button" title={label} aria-label={label} aria-haspopup="dialog" onClick={() => setOpen(true)}><Clock3 size={18} /></button>
    {open && <ScheduleList openChat={openChat} close={() => setOpen(false)} />}</>
}
