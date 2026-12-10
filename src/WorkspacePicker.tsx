import { chatScope, scheduleScope } from '../shared/schedule'
import { getLanguage, t } from './locale'
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Clock3, ArrowRight, ArrowUp, ChevronDown, ChevronRight, Folder, FolderOpen, Pencil, Plus, RotateCcw, Trash2 } from 'lucide-react'
import { workspaceAgentName, type WorkspaceDirectory } from '../shared/workspace'
import type { ManagerSummary } from '../shared/manager'
import { workspaceChats, workspaceKey, type WorkspaceHistory } from './manager-workspaces'
import { dismissDialog } from './dialog-motion'
import { Modal } from './ui'
import { Form } from './forms'
import { api } from './workspace'
import './workspace-picker.css'
import './workspace-history.css'

function RecycleBinIcon({ size, strokeWidth = 1.7 }: { size: number; strokeWidth?: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <ellipse cx="12" cy="5" rx="8" ry="2.5" />
    <path d="M4 5 6 20Q12 23 18 20L20 5M8 10l1 8m7-8-1 8M5.2 14q6.8 2.5 13.6 0" />
  </svg>
}

function folderSearch(address: string, current: string) {
  const windows = /^[A-Za-z]:|^\\\\/.test(current || address)
  const separator = windows ? '\\' : '/'
  const input = windows ? address.replaceAll('/', separator) : address
  if (!input || input === current) return { parent: current, query: '', path: input }
  const absolute = windows ? /^(?:[A-Za-z]:\\|\\\\)/.test(input) : input.startsWith('/')
  const path = absolute || !current ? input : current + (current.endsWith(separator) ? '' : separator) + input
  const end = path.lastIndexOf(separator) + 1
  // Keep the separator on filesystem roots such as / and C:\.
  const parent = path.slice(0, end)
  return { parent: parent.length > (windows ? 3 : 1) ? parent.slice(0, -1) : parent, query: path.slice(end), path }
}

function DirectoryDialog({ value, onClose, onPick, existingPaths, workspacePaths }: {
  value: string
  onClose: () => void
  onPick: (path: string) => void
  workspacePaths?: string[]
  existingPaths?: string[]
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const pick = (path: string) => dismissDialog(dialog.current, () => onPick(path))
  const [target, setTarget] = useState<{ path: string; onLoad?: (path: string) => void }>({ path: value })
  const [address, setAddress] = useState(value)
  const [selected, setSelected] = useState('')
  const [directory, setDirectory] = useState<WorkspaceDirectory | null>(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const folderList = useRef<HTMLDivElement>(null)
  const [preview, setPreview] = useState<{ parent: string; directory?: WorkspaceDirectory; error?: string } | null>(null)
  const search = folderSearch(address, directory?.path ?? '')
  const previewPath = !loading && search.parent && search.parent !== directory?.path ? search.parent : ''
  const result = previewPath && preview?.parent === previewPath ? preview : null
  const listed = previewPath ? result?.directory : directory
  const pending = loading || (!!previewPath && !result)
  const message = error || result?.error
  const query = search.query.toLowerCase()
  const folders = listed?.folders.filter(folder => folder.name.toLowerCase().includes(query))

  const candidate = selected || (address.trim() ? search.path : '')
  const isExisting = !!candidate && existingPaths?.some(path => workspaceKey(path) === workspaceKey(candidate))
  const action = existingPaths ? isExisting ? t('打开工作区', 'Open workspace') : t('添加工作区', 'Add workspace') : t('选择此文件夹', 'Select this folder')

  useEffect(() => {
    if (!previewPath) return
    let active = true
    api<WorkspaceDirectory>('/workspaces/browse', 'POST', { path: previewPath })
      .then(directory => { if (active) setPreview({ parent: previewPath, directory }) })
      .catch(e => { if (active) setPreview({ parent: previewPath, error: e.message }) })
    return () => { active = false }
  }, [previewPath])

  function browse(path: string, onLoad?: (path: string) => void) {
    setSelected('')
    setAddress(path)
    setLoading(true)
    setError('')
    setTarget({ path, onLoad })
  }
  useEffect(() => {
    let active = true
    api<WorkspaceDirectory>('/workspaces/browse', 'POST', { path: target.path })
      .then(result => {
        if (!active) return
        if (target.onLoad) return target.onLoad(result.path)
        setDirectory(result)
        setAddress(result.path)
        if (folderList.current) folderList.current.scrollTop = 0
      })
      .catch(e => {
        if (active) setError(e.message)
      })
      .finally(() => {
        if (active) setLoading(false)
      })
    return () => { active = false }
  }, [target])

  return createPortal(
    <Modal dialogRef={dialog} className="directory-dialog" title={existingPaths ? t('添加工作区', 'Add workspace') : t('选择工作区', 'Select workspace')} onClose={onClose}>
      <div className="workspace-browser">
        {!!workspacePaths?.length && <div className="workspace-recent">
          <span>{t('工作区', 'Workspace')}</span>
          {workspacePaths.map(path => <button type="button" title={path} key={path} onClick={() => browse(path, pick)}>
            <Folder size={13} /><span>{workspaceAgentName(path)}</span>
          </button>)}
        </div>}
        <form className="workspace-address" onSubmit={event => {
          event.preventDefault()
          event.stopPropagation()
          if (address.trim() && !loading) browse(search.path)
        }}>
          <button type="button" className="icon-btn" disabled={pending || !listed?.parent}
            aria-label={t('上一级文件夹', 'Parent folder')} title={t('上一级文件夹', 'Parent folder')} onClick={() => browse(listed!.parent!)}>
            <ArrowUp size={16} />
          </button>
          <input aria-label={t('文件夹路径', 'Folder path')} placeholder={t('输入文件夹名称或路径', 'Enter a folder name or path')} value={address}
            disabled={loading} onFocus={event => event.target.select()} onChange={event => { setSelected(''); setError(''); setAddress(event.target.value) }} />
          <button type="submit" className="icon-btn" aria-label={t('前往文件夹', 'Go to folder')} title={t('前往文件夹', 'Go to folder')}
            disabled={loading || !address}><ArrowRight size={16} /></button>
        </form>
        {message && <p className="workspace-error" role="alert">{message}</p>}
        <div className="workspace-folders-heading"><span>{t('文件夹', 'Folders')}</span>{!pending && !message && <span>{folders?.length ?? 0}{t(' 项', ' items')}</span>}</div>
        <div className="workspace-folders" ref={folderList} aria-label={t('子文件夹', 'Subfolders')} aria-busy={pending}>
          {pending ? <p role="status">{t('正在读取文件夹…', 'Loading folders…')}</p> : folders?.length
            ? folders.map(folder => (
              <div className="workspace-folder" key={folder.path} data-selected={selected === folder.path}>
                <button type="button" aria-pressed={selected === folder.path} title={folder.path}
                  onClick={() => { setError(''); setSelected(folder.path) }} onDoubleClick={() => browse(folder.path)}>
                  <Folder size={17} /><span>{folder.name}</span>
                </button>
                <button type="button" aria-label={t(`进入 ${folder.name}`, `Open ${folder.name}`)} title={t(`进入 ${folder.name}`, `Open ${folder.name}`)} onClick={() => browse(folder.path)}><ChevronRight size={15} /></button>
              </div>
            )) : <p>{message ? t('可输入其他路径。', 'Enter a different path.') : query ? t('没有匹配的文件夹。', 'No matching folders.') : t('此目录下没有子文件夹。', 'This directory has no subfolders.')}</p>}
        </div>
      </div>
      <div className="form-actions workspace-actions">
        <div className="workspace-destination" title={candidate} aria-live="polite"><FolderOpen size={16} /><span>{candidate ? workspaceAgentName(candidate) : t('请选择文件夹', 'Select a folder')}</span></div>
        {!existingPaths && value && <button className="btn" type="button" onClick={() => pick('')}>{t('恢复默认', 'Restore default')}</button>}
        <button className="btn" type="button" onClick={() => dismissDialog(dialog.current, onClose)}>{t('取消', 'Cancel')}</button>
        <button className="btn primary" type="button" disabled={pending || !!message || !candidate}
          onClick={() => browse(candidate, pick)}>{action}</button>
      </div>
    </Modal>,
    document.body,
  )
}

export function AgentAvatar({ path }: { path: string }) {
  const key = workspaceKey(path)
  const hue = Array.from(key).reduce((hash, char) => (hash * 31 + char.codePointAt(0)!) >>> 0, 0) % 360
  return <span className="agent-avatar" style={path ? { background: `hsl(${hue} 47% 46%)` } : { background: 'transparent', borderRadius: 0 }} aria-hidden="true">
    {path === scheduleScope ? <Clock3 size="65%" /> : path ? Array.from(workspaceAgentName(path)).slice(0, 2).join('').toUpperCase() : <img src="/xiao-a-avatar.webp" alt="" draggable={false} />}
  </span>
}

function activityDate(value: string) {
  const date = new Date(value), today = new Date(), yesterday = new Date()
  yesterday.setDate(today.getDate() - 1)
  if (date.toDateString() === today.toDateString()) return date.toLocaleTimeString(getLanguage(), { hour: '2-digit', minute: '2-digit' })
  if (date.toDateString() === yesterday.toDateString()) return t('昨天', 'Yesterday')
  return date.toLocaleDateString(getLanguage(), { month: 'short', day: 'numeric', ...(date.getFullYear() !== today.getFullYear() && { year: 'numeric' }) })
}

type RenameWorkspace = (path: string, name: string) => Promise<void>

function RenameAgentDialog({ path, onRename, onClose }: { path: string; onRename: RenameWorkspace; onClose: () => void }) {
  const original = workspaceAgentName(path)
  const [name, setName] = useState(original)
  const pending = useRef(false)
  return <Modal title={t('重命名 Agent', 'Rename agent')} onClose={() => { if (!pending.current) onClose() }}>
    <Form onClose={onClose} submit={t('重命名', 'Rename')} submitDisabled={!name.trim() || name.trim() === original} onSubmit={async () => {
      const value = name.trim()
      if (!value || value === '.' || value === '..' || /[\\/]/.test(value)) throw new Error(t('请输入文件夹名称，而不是路径。', 'Enter a folder name, not a path.'))
      pending.current = true
      try { await onRename(path, value); onClose() } finally { pending.current = false }
    }}>
      <label>{t('Agent 名称', 'Agent name')}<input required autoFocus value={name} onFocus={event => event.target.select()} onChange={event => setName(event.target.value)} />
        <small>{t('工作区文件夹也会使用新名称。', 'The workspace folder will also use the new name.')}</small>
      </label>
    </Form>
  </Modal>
}

export function WorkspaceRail({ providerMissing, brand, history, summaries, detail, setDetail, onChange, onRename, onRemove, onRestore, onDelete, onMove, arrivingProjects, onProjectArrived }: {
  arrivingProjects: string[]; onProjectArrived: (key: string) => void
  detail: string | null; setDetail: (path: string | null) => void
  providerMissing: boolean
  brand: ReactNode; summaries: ManagerSummary[] | null
  history: WorkspaceHistory; onChange: (path: string) => void; onRemove: (path: string) => void
  onRename: RenameWorkspace
  onMove: (source: string, target: string) => void
  onRestore: (path: string) => void; onDelete: (paths: string[], directories: boolean) => Promise<void>
}) {
  const [renamePath, setRenamePath] = useState('')
  const editNameButton = useRef<HTMLButtonElement>(null)
  const renameSucceeded = useRef(false)
  useLayoutEffect(() => {
    if (!renamePath && renameSucceeded.current) {
      renameSucceeded.current = false
      // The nested modal restores its opener. After a save there is no next edit.
      editNameButton.current?.blur()
    }
  }, [renamePath])
  const [trashOpen, setTrashOpen] = useState(false)
  const [targets, setTargets] = useState<string[]>([])
  const [directories, setDirectories] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [deleteError, setDeleteError] = useState('')
  function confirmDelete(paths: string[]) {
    setTargets(paths); setDirectories(false); setDeleteError('')
  }
  const trashedPaths = history.trashedPaths ?? []
  const [adding, setAdding] = useState(false)
  const [dragged, setDragged] = useState('')
  const [dropTarget, setDropTarget] = useState('')
  function endDrag() {
    setDragged('')
    setDropTarget('')
  }

  const [preview, setPreview] = useState(false)
  const detailChats = detail !== null && summaries ? workspaceChats(summaries, detail) : null
  const isWorking = (chat: ManagerSummary) => chat.status === 'pending' || chat.workflowRunning
  const workingPaths = new Set(summaries?.filter(isWorking).map(chat => workspaceKey(chatScope(chat))))
  const paths = ['', scheduleScope, ...history.paths]
  const workingCount = paths.filter(path => workingPaths.has(workspaceKey(path))).length
  return <aside className="workspace-rail" aria-label={t('工作区列表', 'Workspaces')}>
    <header>{brand}<span className="workspace-activity-summary" role="status">{workingCount > 0 && <><span className="agent-activity-dot" aria-hidden="true" />{workingCount}{t(' 个工作中', ' working')}</>}</span>
      <button className="icon-btn workspace-trash" aria-label={t('回收箱', 'Trash')} title={trashedPaths.length ? t(`回收箱 · ${trashedPaths.length} 个 Agent`, `Trash · ${trashedPaths.length} agents`) : t('回收箱', 'Trash')} aria-haspopup="dialog" onClick={() => setTrashOpen(true)}>
        <RecycleBinIcon size={17} />{trashedPaths.length > 0 && <span className="workspace-trash-dot" />}
      </button>
      <button className="icon-btn workspace-add" aria-label={t('添加工作区', 'Add workspace')} title={t('添加工作区', 'Add workspace')} aria-haspopup="dialog" onClick={() => setAdding(true)}><Plus size={17} /></button>
    </header>
    <div className="workspace-rows">{paths.map(path => {
      const chats = summaries ? workspaceChats(summaries, path) : []
      const unreadCount = chats.filter(chat => chat.unreadReplyId).length
      const working = workingPaths.has(workspaceKey(path))
      const latest = chats.find(isWorking) ?? chats[0]
      const name = workspaceAgentName(path), selected = workspaceKey(history.current) === workspaceKey(path)
      const project = !!path && path !== scheduleScope
      const canDrop = !!dragged && project && dragged !== path
      const edge = canDrop && path === dropTarget
        ? history.paths.indexOf(dragged) < history.paths.indexOf(path) ? 'bottom' : 'top'
        : undefined
      const arriving = arrivingProjects.includes(workspaceKey(path))
      return <div className="workspace-row" key={workspaceKey(path)} data-selected={selected}
        data-working={working || undefined}
        data-arriving={arriving || undefined}
        onAnimationEnd={event => {
          if (event.target === event.currentTarget && event.animationName === 'workspace-project-highlight')
            onProjectArrived(workspaceKey(path))
        }}
        draggable={project} data-drop-edge={edge}
        onDragStart={event => {
          if (!project) { event.preventDefault(); return }
          event.dataTransfer.effectAllowed = 'move'
          event.dataTransfer.setData('application/x-alpha-workspace', 'move')
          setDragged(path)
        }}
        onDragOver={event => {
          if (!canDrop) return
          event.preventDefault()
          event.dataTransfer.dropEffect = 'move'
          setDropTarget(path)
        }}
        onDragLeave={event => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDropTarget('')
        }}
        onDrop={event => {
          if (!canDrop) return
          event.preventDefault()
          onMove(dragged, path)
          endDrag()
        }}
        onDragEnd={endDrag}>
        <button className="agent-profile" title={t(`查看 ${name} 的详情`, `View details for ${name}`)} aria-haspopup="dialog" aria-label={t(`${name} 的 Agent 详情`, `Agent details for ${name}`)} onClick={() => setDetail(path)}><AgentAvatar path={path} />{unreadCount > 0 && <i className="im-unread-badge" aria-label={t(`${unreadCount} 个未读会话`, `${unreadCount} unread chats`)}>{unreadCount > 99 ? '99+' : unreadCount}</i>}{working && <span className="agent-activity-dot" aria-hidden="true" />}</button>
        <button className="workspace-choice" title={path === scheduleScope ? name : path || name} aria-pressed={selected} onClick={() => onChange(path)}>
          <span><b>{name}</b>{working ? <span className="agent-working-badge">{t('工作中', 'Working')}</span> : latest && <time dateTime={latest.updatedAt}>{activityDate(latest.updatedAt)}</time>}</span>
          <small>{!path && providerMissing ? t('尚未配置模型供应商，点击小 A 前往配置。', 'No model provider configured. Open Xiao A to set one up.') : latest ? latest.preview || t('暂无消息', 'No messages yet') : summaries ? t('暂无对话', 'No chats yet') : '…'}</small>
        </button>
      </div>
    })}</div>
    {detail !== null && <Modal className="agent-detail-modal" title={t('Agent 详情', 'Agent details')} onClose={() => setDetail(null)}>
      <div className="agent-detail">
        <div className="agent-identity">
          <button className="agent-avatar-zoom" title={t('查看头像大图', 'View full-size avatar')} aria-label={t('查看头像大图', 'View full-size avatar')} aria-haspopup="dialog" onClick={() => setPreview(true)}>
            <AgentAvatar path={detail} />
          </button>
          <div className="agent-detail-name"><strong>{workspaceAgentName(detail)}</strong>
            {detail && detail !== scheduleScope && <button ref={editNameButton} type="button" className="icon-btn" aria-label={t('重命名 Agent', 'Rename agent')} title={t('重命名 Agent', 'Rename agent')} aria-haspopup="dialog" onClick={() => setRenamePath(detail)}><Pencil size={15} /></button>}
          </div>
          {workingPaths.has(workspaceKey(detail)) && <span className="agent-working-badge"><span className="agent-activity-dot" aria-hidden="true" />{t('工作中', 'Working')}</span>}
          <small>{detailChats?.length ?? '—'}{t(' 个对话', ' chats')}</small>
        </div>
        <dl>{detail !== scheduleScope && <div><dt>{t('工作区路径', 'Workspace path')}</dt><dd>{detail || t('按对话自动分配独立目录', 'A separate directory is assigned to each chat')}</dd></div>}

          {detailChats?.[0] && <>
            <div><dt>{t('最近对话', 'Latest chat')}</dt><dd>{detailChats[0].title}</dd></div>
            <div><dt>{t('最近活动', 'Last active')}</dt><dd>{new Date(detailChats[0].updatedAt).toLocaleString(getLanguage())}</dd></div>
          </>}
        </dl>
        {detail && detail !== scheduleScope && <button className="agent-remove" onClick={() => { onRemove(detail); setDetail(null) }}>{t('移入回收箱', 'Move to Trash')}</button>}
      </div>
    </Modal>}
    {renamePath && <RenameAgentDialog path={renamePath} onRename={async (path, name) => {
      await onRename(path, name)
      renameSucceeded.current = true
    }} onClose={() => setRenamePath('')} />}
    {preview && detail !== null && <Modal className="agent-avatar-preview" title={t(`${workspaceAgentName(detail)} 的头像`, `Avatar for ${workspaceAgentName(detail)}`)} onClose={() => setPreview(false)}>
      {detail ? <AgentAvatar path={detail} /> : <img src={new URL('../outputs/xiao-a-silver-avatar.png', import.meta.url).href} alt={t('小A的银灰狼娘头像', 'Xiao A’s silver wolf avatar')} />}
    </Modal>}
    {trashOpen && <Modal className="agent-trash-modal" title={t('回收箱', 'Trash')} onClose={() => setTrashOpen(false)}>
      <div className="agent-trash-toolbar">
        <span>{trashedPaths.length}{t(' 个 Agent', ' agents')}</span>
        <button className="btn compact agent-trash-clear" disabled={!trashedPaths.length} onClick={() => confirmDelete(trashedPaths)}><Trash2 size={14} />{t('一键清空', 'Empty Trash')}</button>
      </div>
      <div className="agent-trash-list" aria-label={t('已移除的 Agent', 'Removed agents')}>
        {trashedPaths.length ? trashedPaths.map(path => <div className="agent-trash-row" key={workspaceKey(path)}>
          <AgentAvatar path={path} />
          <div className="agent-trash-identity"><strong>{workspaceAgentName(path)}</strong><small title={path}>{path}</small></div>
          <button className="icon-btn" aria-label={t(`恢复 ${workspaceAgentName(path)}`, `Restore ${workspaceAgentName(path)}`)} title={t('恢复', 'Restore')} onClick={() => onRestore(path)}><RotateCcw size={16} /></button>
          <button className="icon-btn agent-trash-delete" aria-label={t(`删除 ${workspaceAgentName(path)}`, `Delete ${workspaceAgentName(path)}`)} title={t('永久删除记录', 'Permanently delete record')} onClick={() => confirmDelete([path])}><Trash2 size={16} /></button>
        </div>) : <div className="agent-trash-empty" role="status"><RecycleBinIcon size={30} strokeWidth={1.3} /><p>{t('回收箱为空', 'Trash is empty')}</p></div>}
      </div>
    </Modal>}
    {targets.length > 0 && <Modal title={t('确认删除', 'Confirm deletion')} onClose={() => { if (!deleting) setTargets([]) }}>
      <div className="trash-confirm">
        <strong>{t(`删除 ${targets.length} 条 Agent 记录？`, `Delete ${targets.length} agent record(s)?`)}</strong>
        <ul>{targets.map(path => <li key={path}>{path}</li>)}</ul>
        <label><input type="checkbox" checked={directories} disabled={deleting} onChange={e => setDirectories(e.target.checked)} />{t('同时永久删除工作区目录及其全部文件', 'Also permanently delete the workspace folders and all their files')}</label>
        {deleteError && <p role="alert">{deleteError}</p>}
        <footer><button className="btn" disabled={deleting} onClick={() => setTargets([])}>{t('取消', 'Cancel')}</button>
          <button className="btn danger-text" disabled={deleting} onClick={async () => {
            setDeleting(true)
            try { await onDelete(targets, directories); setTargets([]) }
            catch (error) { setDeleteError(error instanceof Error ? error.message : String(error)) }
            finally { setDeleting(false) }
          }}>{directories ? t('删除记录和目录', 'Delete records and folders') : t('仅删除记录', 'Delete records only')}</button></footer>
      </div>
    </Modal>}
    {adding && <DirectoryDialog value="" existingPaths={history.paths} onClose={() => setAdding(false)} onPick={path => { setAdding(false); onChange(path) }} />}
  </aside>
}

export function WorkspacePicker({ value = '', workspacePaths, onChange, disabled }: {
  value?: string; workspacePaths: string[]; onChange: (path: string) => void; disabled?: boolean
}) {
  const [open, setOpen] = useState(false)
  function pick(path: string) {
    setOpen(false)
    onChange(path)
  }
  return <>
    <button type="button" className="btn workspace-trigger" disabled={disabled} aria-haspopup="dialog"
      aria-label={t('选择工作区，当前为', 'Select workspace, currently ') + (value || workspaceAgentName())} title={value || t('选择工作区', 'Select workspace')} onClick={() => setOpen(true)}>
      <FolderOpen size={15} /><span>{workspaceAgentName(value)}</span><ChevronDown size={12} />
    </button>
    {open && <DirectoryDialog value={value} workspacePaths={workspacePaths} onPick={pick} onClose={() => setOpen(false)} />}
  </>
}
