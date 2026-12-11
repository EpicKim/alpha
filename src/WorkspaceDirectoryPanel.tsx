import { t } from './locale'
import { useEffect, useId, useLayoutEffect, useRef, useState, type DragEvent, type KeyboardEvent, type ReactNode } from 'react'
import { ChevronDown, ChevronRight, File, FilePlus2, Folder, FolderOpen, FolderPlus, Link2 } from 'lucide-react'
import type { WorkspaceEntry, WorkspaceEntryMutation } from '../shared/workspace'
import { FilePreview } from './FilePreview'
import { Modal } from './ui'
import { api } from './workspace'
import { WorkspaceMenu } from './WorkspaceMenu'
import { usePanelExpansion, WorkspacePanel } from './WorkspacePanel'

type Item = { path: string; kind: WorkspaceEntry['kind'] }
type Edit = { action: 'rename' | 'createFile' | 'createFolder'; folder: string; item?: Item }

const folderSnapshots = new Map<string, WorkspaceEntry[]>()
const directoryViews = new Map<string, { expanded: Set<string>; selected: Item | null; scrollTop: number }>()

const parent = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf('/')))
const basename = (path: string) => path.slice(path.lastIndexOf('/') + 1)
const join = (folder: string, name: string) => folder ? folder + '/' + name : name
const container = (item: Item | null) => item?.kind === 'folder' ? item.path : parent(item?.path ?? '')
const within = (path: string, folder: string) => path === folder || path.startsWith(folder + '/')

function FolderContents({ workspacePath, folder, revision, draft, row }: {
  workspacePath: string; folder: string; revision: number; draft: ReactNode; row: (item: Item) => ReactNode
}) {
  const cacheKey = JSON.stringify([workspacePath, folder])
  const [entries, setEntries] = useState<WorkspaceEntry[] | undefined>(() => folderSnapshots.get(cacheKey))
  const [error, setError] = useState('')
  useEffect(() => {
    let active = true
    let timer: ReturnType<typeof setTimeout>
    async function refresh() {
      try {
        const items = await api<WorkspaceEntry[]>('/workspaces/entries', 'POST', { workspacePath, folder })
        if (active) {
          folderSnapshots.set(cacheKey, items)
          setEntries(items)
          setError('')
        }
      } catch (cause) {
        if (active) setError(cause instanceof Error ? cause.message : t('无法读取目录', 'Could not read directory'))
      } finally {
        if (active) timer = setTimeout(refresh, document.hidden ? 15000 : 5000)
      }
    }
    void refresh()
    return () => { active = false; clearTimeout(timer) }
  }, [workspacePath, folder, revision])
  return <ul role={folder ? 'group' : 'presentation'}>
    {draft && <li role="none">{draft}</li>}
    {!error && entries?.map(({ name, kind }) => row({ path: join(folder, name), kind }))}
    {(error || (!entries?.length && !draft)) && <li role="none" className="directory-note">
      {error || (entries ? t('空文件夹', 'Empty folder') : t('正在读取…', 'Loading…'))}
    </li>}
  </ul>
}

function NameEditor({ edit, busy, onSave, onCancel }: {
  edit: Edit; busy: boolean; onSave: (value: string) => void; onCancel: (refocus: boolean) => void
}) {
  const input = useRef<HTMLInputElement>(null)
  const name = edit.item ? basename(edit.item.path) : ''
  const folder = edit.action === 'createFolder' || edit.item?.kind === 'folder'
  const label = edit.action === 'rename' ? t('重命名', 'Rename') : folder ? t('新建文件夹', 'New folder') : t('新建文件', 'New file')
  useLayoutEffect(() => {
    const field = input.current!
    field.focus()
    const dot = name.lastIndexOf('.')
    field.setSelectionRange(0, !folder && dot > 0 ? dot : name.length)
  }, [name, folder])
  return <form className="directory-row directory-edit" onSubmit={event => {
    event.preventDefault()
    if (!busy) onSave(input.current!.value)
  }}>
    {folder ? <Folder size={15} /> : <File size={14} />}
    <input ref={input} defaultValue={name} aria-label={label} readOnly={busy} autoComplete="off" spellCheck={false}
      onBlur={() => { if (!busy) onCancel(false) }}
      onKeyDown={event => {
        event.stopPropagation()
        if (event.nativeEvent.isComposing || event.keyCode === 229) {
          if (event.key === 'Enter') event.preventDefault()
        } else if (event.key === 'Escape') {
          event.preventDefault()
          if (!busy) onCancel(true)
        }
      }} />
  </form>
}

function DirectoryExplorer({ workspacePath }: { workspacePath: string }) {
  const tree = useRef<HTMLDivElement>(null)
  const treeId = useId()
  const [expanded, setExpanded] = useState(() => directoryViews.get(workspacePath)?.expanded ?? new Set<string>())
  const [selected, select] = useState<Item | null>(() => directoryViews.get(workspacePath)?.selected ?? null)
  useLayoutEffect(() => {
    if (tree.current) tree.current.scrollTop = directoryViews.get(workspacePath)?.scrollTop ?? 0
  }, [workspacePath])
  useLayoutEffect(() => {
    directoryViews.set(workspacePath, { expanded, selected, scrollTop: tree.current?.scrollTop ?? 0 })
  }, [workspacePath, expanded, selected])
  const [edit, setEdit] = useState<Edit | null>(null)
  const [preview, setPreview] = useState('')
  const [menu, setMenu] = useState<{ x: number; y: number; item: Item | null } | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<Item | null>(null)
  const [cut, setCut] = useState<Item | null>(null)
  const [drag, setDrag] = useState<Item | null>(null)
  const [over, setOver] = useState<string | null>(null)
  const [revision, refresh] = useState(0)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const lock = useRef(false)
  const reveal = useRef('')
  const rowId = (path: string) => treeId + '-' + encodeURIComponent(path)
  useEffect(() => {
    function changed(event: Event) {
      const workspace = (event as CustomEvent<string>).detail
      if (workspace === workspacePath || workspace.startsWith(workspacePath + '/')) refresh(value => value + 1)
    }
    window.addEventListener('workspace-files-changed', changed)
    return () => window.removeEventListener('workspace-files-changed', changed)
  }, [workspacePath])
  useEffect(() => {
    if (!drag || !over || expanded.has(over)) return
    const timer = setTimeout(() => setExpanded(current => new Set(current).add(over)), 650)
    return () => clearTimeout(timer)
  }, [drag, over, expanded])

  function focusItem(item: Item | null) {
    select(item)
    tree.current?.focus({ preventScroll: true })
    const row = item && document.getElementById(rowId(item.path))
    if (row) row.scrollIntoView({ block: 'nearest' })
    reveal.current = item && !row ? item.path : ''
  }
  function toggle(path: string) {
    setExpanded(current => {
      const next = new Set(current)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return next
    })
  }
  function startEdit(action: Edit['action'], item: Item | null) {
    if (lock.current || (action === 'rename' && !item)) return
    const folder = action === 'rename' ? parent(item!.path) : container(item)
    if (folder) setExpanded(current => new Set(current).add(folder))
    setError('')
    setEdit({ action, folder, item: action === 'rename' && item ? item : undefined })
  }
  function finishEdit(refocus = true) {
    setEdit(null)
    setError('')
    if (refocus) focusItem(selected)
  }
  async function apply(change: WorkspaceEntryMutation, kind: Item['kind']) {
    if (lock.current) return
    lock.current = true
    setBusy(true)
    setError('')
    try {
      const { path } = await api<{ path: string }>('/workspaces/entries', 'PUT', { workspacePath, ...change })
      if (change.action === 'delete') {
        setExpanded(current => new Set([...current].filter(entry => !within(entry, change.path))))
        if (selected && within(selected.path, change.path)) {
          select(null)
          tree.current?.focus({ preventScroll: true })
        }
        if (cut && within(cut.path, change.path)) setCut(null)
        if (preview && within(preview, change.path)) setPreview('')
      } else {
        setExpanded(current => {
          const next = new Set<string>()
          for (const entry of current) {
            next.add(change.action === 'move' && within(entry, change.path) ? path + entry.slice(change.path.length) : entry)
          }
          for (let folder = parent(path); folder; folder = parent(folder)) next.add(folder)
          return next
        })
        if (change.action === 'move' && cut && within(cut.path, change.path)) setCut(null)
        focusItem({ path, kind })
      }
      setEdit(null)
      window.dispatchEvent(new CustomEvent('workspace-files-changed', { detail: workspacePath }))
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('文件操作失败', 'File operation failed'))
    } finally {
      lock.current = false
      setBusy(false)
    }
  }
  function save(value: string) {
    if (!edit) return
    if (!value.trim()) { setError(t('请输入名称', 'Enter a name')); return }
    const path = join(edit.folder, value)
    if (edit.action === 'rename' && edit.item) {
      if (path === edit.item.path) { finishEdit(); return }
      void apply({ action: 'move', path: edit.item.path, target: path }, edit.item.kind)
    } else if (edit.action !== 'rename') {
      void apply({ action: edit.action, path }, edit.action === 'createFolder' ? 'folder' : 'file')
    }
  }
  function canMove(item: Item | null, folder: string) {
    return !!item && parent(item.path) !== folder && !within(folder, item.path)
  }
  function move(item: Item | null, folder: string) {
    if (item && canMove(item, folder)) void apply({ action: 'move', path: item.path, target: join(folder, basename(item.path)) }, item.kind)
  }
  function remove(item: Item | null) {
    if (!item || busy) return
    setDeleteTarget(item)
  }
  function confirmRemove() {
    if (!deleteTarget || busy) return
    const target = deleteTarget
    setDeleteTarget(null)
    void apply({ action: 'delete', path: target.path }, target.kind)
  }
  function dropHandlers(folder: string) {
    return {
      onDragOver(event: DragEvent) {
        if (!drag) return
        event.stopPropagation()
        const allowed = !busy && canMove(drag, folder)
        event.preventDefault()
        event.dataTransfer.dropEffect = allowed ? 'move' : 'none'
        setOver(allowed ? folder : null)
      },
      onDrop(event: DragEvent) {
        if (!drag) return
        event.preventDefault()
        event.stopPropagation()
        move(drag, folder)
        setOver(null)
        setDrag(null)
      },
    }
  }
  function context(event: React.MouseEvent, item: Item | null) {
    if (edit || busy) return
    event.preventDefault()
    event.stopPropagation()
    focusItem(item)
    setMenu({ x: event.clientX, y: event.clientY, item })
  }
  function keyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (busy || edit || event.nativeEvent.isComposing) return
    const rows = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button[data-path]')]
    const index = rows.findIndex(row => row.dataset.path === selected?.path)
    const current = index < 0 ? null : selected
    function pick(row?: HTMLButtonElement) {
      if (row) focusItem({ path: row.dataset.path!, kind: row.dataset.kind as Item['kind'] })
    }
    if (event.metaKey || event.ctrlKey) {
      if (event.key.toLowerCase() === 'x' && current) setCut(current)
      else if (event.key.toLowerCase() === 'v' && cut) move(cut, container(current))
      else if (event.key === 'ArrowDown' && current && current.kind !== 'folder') setPreview(current.path)
      else return
    } else {
      switch (event.key) {
        case 'Enter': case 'F2': startEdit('rename', current); break
        case 'ArrowDown': pick(rows[Math.min(index + 1, rows.length - 1)]); break
        case 'ArrowUp': pick(rows[Math.max(index - 1, 0)]); break
        case 'Home': pick(rows[0]); break
        case 'End': pick(rows.at(-1)); break
        case 'ArrowRight':
          if (current?.kind === 'folder') {
            if (!expanded.has(current.path)) toggle(current.path)
            else if (rows[index + 1] && parent(rows[index + 1].dataset.path!) === current.path) pick(rows[index + 1])
          }
          break
        case 'ArrowLeft':
          if (current?.kind === 'folder' && expanded.has(current.path)) toggle(current.path)
          else if (current) focusItem(parent(current.path) ? { path: parent(current.path), kind: 'folder' } : null)
          break
        case ' ':
          if (current?.kind === 'folder') toggle(current.path)
          else if (current) setPreview(current.path)
          break
        case 'Escape': setCut(null); setError(''); break
        case 'ContextMenu': case 'F10': {
          if (event.key === 'F10' && !event.shiftKey) return
          const rect = (rows[index] ?? event.currentTarget).getBoundingClientRect()
          setMenu({ x: rect.left + 12, y: rect.bottom, item: current })
          break
        }
        default: return
      }
    }
    event.preventDefault()
    event.stopPropagation()
  }

  const editor = edit && <NameEditor key={edit.action + ':' + (edit.item?.path ?? edit.folder)} edit={edit} busy={busy} onSave={save} onCancel={finishEdit} />
  function contents(folder: string): ReactNode {
    return <FolderContents workspacePath={workspacePath} folder={folder} revision={revision}
      draft={edit?.folder === folder && !edit.item && editor} row={row} />
  }
  function row(item: Item) {
    const { path, kind } = item
    const folder = kind === 'folder'
    const open = folder && expanded.has(path)
    const selectedRow = selected?.path === path
    return <li role="none" key={path} {...dropHandlers(container(item))} onContextMenu={event => context(event, item)}>
      {edit?.item?.path === path ? editor : <button type="button" role="treeitem" tabIndex={-1} id={rowId(path)}
        ref={element => { if (element && reveal.current === path) { element.scrollIntoView({ block: 'nearest' }); reveal.current = '' } }}
        data-path={path} data-kind={kind} aria-selected={selectedRow} aria-expanded={folder ? open : undefined}
        aria-level={path.split('/').length} data-cut={cut?.path === path} data-drop={over === path}
        className={'directory-row' + (folder ? '' : ' directory-file')} title={path}
        onClick={event => { focusItem(item); if (folder && event.detail < 2) toggle(path) }} onDoubleClick={() => { if (!folder) setPreview(path) }}
        draggable={!busy && !edit}
        onDragStart={event => {
          event.dataTransfer.effectAllowed = 'move'
          event.dataTransfer.setData('text/plain', path)
          select(item)
          setDrag(item)
        }}
        onDragEnd={() => { setDrag(null); setOver(null) }}>
        {folder && (open ? <ChevronDown size={12} /> : <ChevronRight size={12} />)}
        {folder ? open ? <FolderOpen size={15} /> : <Folder size={15} /> : kind === 'link' ? <Link2 size={14} /> : <File size={14} />}
        <span>{basename(path)}</span>
      </button>}
      {open && contents(path)}
    </li>
  }
  const target = menu?.item ?? null
  const rootName = workspacePath.split(/[\\/]/).filter(Boolean).at(-1) || workspacePath
  return <>
    <div className="directory-toolbar" onContextMenu={event => context(event, null)} {...dropHandlers('')} data-drop={over === ''}>
      <button type="button" className="directory-root" title={workspacePath} onClick={() => focusItem(null)}>{rootName}</button>
      <button type="button" title={t('新建文件', 'New file')} aria-label={t('新建文件', 'New file')} disabled={busy} onClick={() => startEdit('createFile', selected)}><FilePlus2 size={14} /></button>
      <button type="button" title={t('新建文件夹', 'New folder')} aria-label={t('新建文件夹', 'New folder')} disabled={busy} onClick={() => startEdit('createFolder', selected)}><FolderPlus size={15} /></button>
    </div>
    <div className="directory-tree" ref={tree} role="tree" tabIndex={0} aria-label={t('工作区文件', 'Workspace files')}
      onScroll={event => directoryViews.set(workspacePath, { expanded, selected, scrollTop: event.currentTarget.scrollTop })}
      aria-activedescendant={selected && !edit ? rowId(selected.path) : undefined} onKeyDown={keyDown}
      onContextMenu={event => context(event, null)} {...dropHandlers('')}
      onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setOver(null) }}>
      {contents('')}
    </div>
    {error && <p className="directory-error" role="alert">{error}</p>}
    {menu && <WorkspaceMenu x={menu.x} y={menu.y} label={t('目录操作', 'Directory actions')} onClose={() => setMenu(null)} items={[
      ...(target && target.kind !== 'folder' ? [{ label: t('打开', 'Open'), action: () => setPreview(target.path) }] : []),
      ...(target && /Mac/i.test(navigator.platform) ? [{ label: t('在 Finder 中显示', 'Reveal in Finder'), action: async () => {
        setError('')
        try { await api('/workspaces/reveal', 'POST', { workspacePath, path: target.path }) }
        catch (cause) { setError(cause instanceof Error ? cause.message : t('无法打开 Finder', 'Could not open Finder')) }
      } }] : []),
      { label: t('新建文件', 'New file'), action: () => startEdit('createFile', target) },
      { label: t('新建文件夹', 'New folder'), action: () => startEdit('createFolder', target) },
      ...(target ? [
        { label: t('重命名', 'Rename'), shortcut: '↵', action: () => startEdit('rename', target) },
        { label: t('剪切', 'Cut'), action: () => setCut(target) },
        { label: t('删除', 'Delete'), action: () => remove(target) },
      ] : []),
      { label: t('粘贴', 'Paste'), action: () => move(cut, container(target)), disabled: !canMove(cut, container(target)) },
    ]} />}
    {deleteTarget && <Modal className="directory-delete-dialog" title={t('确认删除', 'Confirm deletion')} onClose={() => setDeleteTarget(null)}>
      <div className="directory-delete-body">
        <p>{deleteTarget.kind === 'folder'
          ? t(`确定要删除文件夹「${basename(deleteTarget.path)}」及其全部内容吗？`, `Delete folder “${basename(deleteTarget.path)}” and all its contents?`)
          : t(`确定要删除文件「${basename(deleteTarget.path)}」吗？`, `Delete file “${basename(deleteTarget.path)}”?`)}</p>
      </div>
      <footer className="form-actions">
        <button type="button" className="btn" onClick={() => setDeleteTarget(null)}>{t('取消', 'Cancel')}</button>
        <button type="button" className="btn directory-delete-confirm" onClick={confirmRemove}>{t('删除', 'Delete')}</button>
      </footer>
    </Modal>}
    {preview && <FilePreview path={preview} workspace={workspacePath} onClose={() => setPreview('')} />}
  </>
}

export function WorkspaceDirectoryPanel({ workspacePath }: { workspacePath: string }) {
  const panel = usePanelExpansion('directory')
  return <WorkspacePanel className="directory-panel" label={t('目录', 'Files')} icon={Folder} {...panel}>
    <DirectoryExplorer key={workspacePath} workspacePath={workspacePath} />
  </WorkspacePanel>
}
