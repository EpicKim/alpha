import { t } from './locale'
import { DiffPatch } from './DiffPatch'
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { BookMarked, ChevronDown, FolderGit2, GitBranch, Minus, Plus, Undo2 } from 'lucide-react'
import { canApplyFileAction, commitScope, discardPaths, discardScope, type GitChange, type GitDiffImage, type GitFileAction, type GitGroup, type GitSelection, type GitSnapshot } from '../shared/git-changes'
import { readCommitOption } from './commit-preference'
import { commitTurnText, type GitAction } from './git-action-flow'
import { Modal, PreviewModal } from './ui'
import { WorkspaceMenu } from './WorkspaceMenu'
import { usePanelExpansion, WorkspacePanel } from './WorkspacePanel'
import './manager-git.css'
import './manager-git-actions.css'

const groupLabel = (group: GitGroup) => ({ staged: t('已暂存', 'Staged'), unstaged: t('未暂存', 'Unstaged'), untracked: t('未跟踪', 'Untracked') })[group]
const groups: GitGroup[] = ['unstaged', 'untracked', 'staged']
const statusLabel = (status: string) => {
  const statuses: Record<string, string> = { A: t('新增', 'Added'), M: t('修改', 'Modified'), D: t('删除', 'Deleted'), R: t('重命名', 'Renamed'), C: t('复制', 'Copied'), T: t('类型变化', 'Type changed'), U: t('冲突', 'Conflict'), '?': t('未跟踪', 'Untracked') }
  return statuses[status]
}
const empty: GitSnapshot = { entries: [] }
// Restore the last list immediately when returning to a workspace, then refresh it.
const repositorySnapshots = new Map<string, GitSnapshot>()
type DiscardReview = Pick<GitSnapshot, 'branch' | 'detachedHead'> & { scope: GitChange[] } &
  ({ action: 'discard' } | { action: 'discardFile'; discardVersion: string })

function matchesReview(review: DiscardReview, snapshot: GitSnapshot) {
  const file = review.scope[0]
  const current = review.action === 'discard' ? discardScope(snapshot.entries)
    : snapshot.entries.filter(item => item.group === file.group && item.path === file.path)
  return review.branch === snapshot.branch && review.detachedHead === snapshot.detachedHead && JSON.stringify(current) === JSON.stringify(review.scope)
}

function DiscardDialog({ review, onClose, confirm }: { review: DiscardReview; onClose: () => void; confirm: () => void }) {
  const submit = useRef<HTMLButtonElement>(null)
  useLayoutEffect(() => { submit.current?.focus() }, [])
  const file = review.scope[0]
  const single = review.action === 'discardFile'
  const paths = discardPaths(review.scope)
  const modules = new Map(review.scope.filter(item => item.restoreCommit).map(item => [item.path, item.restoreCommit]))
  const title = single ? (file.group === 'untracked' ? t('删除未跟踪文件？', 'Delete untracked file?') : file.status === 'D' ? t('恢复已删除的文件？', 'Restore deleted file?') : t('丢弃文件更改？', 'Discard file changes?')) : t(`丢弃以下 ${paths.length} 项改动？`, `Discard these ${paths.length} changes?`)
  return <Modal title={title} onClose={onClose} className="git-discard-dialog">
    <div className="git-discard-body">{single ? <><strong>{file.path}</strong><p>{file.group === 'untracked' ? t('此文件将永久删除。', 'This file will be permanently deleted.') : t('文件将恢复到暂存区中的版本。', 'The file will be restored to its staged version.')}</p></>
      : <><ul>{paths.map(path => <li key={path}>{path}{modules.has(path) && t(` · 子模块将还原到 ${modules.get(path)?.slice(0, 7)}`, ` · Submodule will be restored to ${modules.get(path)?.slice(0, 7)}`)}</li>)}</ul><p>{t('已暂存和未暂存的改动都会丢弃，新增文件会被删除。', 'Staged and unstaged changes will be discarded. New files will be deleted.')}</p></>}</div>
    <form className="form-actions" onSubmit={event => { event.preventDefault(); confirm() }}>
      <button type="button" className="btn compact" onClick={onClose}>{t('取消', 'Cancel')}</button>
      <button type="submit" className="btn compact git-danger" ref={submit}>{single && file.status === 'D' ? t('恢复文件', 'Restore file') : single && file.group === 'untracked' ? t('删除文件', 'Delete file') : t('确认丢弃', 'Confirm discard')}</button>
    </form>
  </Modal>
}

// A fast reopen can reuse the scroller before the collapse animation unmounts it.
function useGitScrollRef() {
  const { expanded } = usePanelExpansion('git')
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (expanded && ref.current) ref.current.scrollTop = 0
  }, [expanded])
  return ref
}

function GitFiles({ entries, busy, select, apply }: {
  entries: GitChange[]; busy: boolean; select: (file: GitChange) => void; apply: (action: GitFileAction, file: GitChange) => void
}) {
  const [menu, setMenu] = useState<{ x: number; y: number; file: GitChange } | null>(null)
  const list = useGitScrollRef()
  function rowKey(event: KeyboardEvent<HTMLButtonElement>, file: GitChange) {
    if (event.key === 'Delete' || event.key === 'Backspace') {
      event.preventDefault()
      if (!busy && !event.repeat && canApplyFileAction('discardFile', file)) apply('discardFile', file)
    } else if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
      event.preventDefault()
      const rect = event.currentTarget.getBoundingClientRect()
      setMenu({ x: rect.left + 12, y: rect.bottom, file })
    } else if (['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) {
      event.preventDefault()
      const rows = Array.from(list.current!.querySelectorAll<HTMLButtonElement>('.git-file-open'))
      const index = rows.indexOf(event.currentTarget)
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? rows.length - 1 : index + (event.key === 'ArrowDown' ? 1 : -1)
      rows[next]?.focus()
    }
  }
  const indexAction = (file: GitChange) => file.group === 'staged' ? 'unstage' : 'stage'
  const indexLabel = (file: GitChange) => file.status === 'U' ? t('标记为已解决并暂存', 'Mark resolved and stage') : file.group === 'staged' ? t('取消暂存', 'Unstage') : t('暂存更改', 'Stage changes')
  const menuFile = menu && entries.find(file => file.group === menu.file.group && file.path === menu.file.path)
  return <div className="git-files" ref={list}><div className="git-scroll-content">{groups.map(group => {
    const files = entries.filter(item => item.group === group)
    if (!files.length) return null
    const IndexIcon = group === 'staged' ? Minus : Plus
    return <section key={group} aria-label={groupLabel(group)} data-group={group}>
      <h3>{groupLabel(group)} <small>{files.length}</small></h3>
      {files.map(file => <div className="git-file-row" key={file.path} onContextMenu={event => {
        event.preventDefault()
        event.currentTarget.querySelector('button')?.focus()
        setMenu({ file, x: event.clientX, y: event.clientY })
      }}>
        <button className="git-file-open" type="button" aria-haspopup="dialog" title={(file.from ? file.from + ' → ' : '') + file.path + ' · ' + (statusLabel(file.status) ?? file.status)} onClick={() => select(file)} onKeyDown={event => rowKey(event, file)}>
          {file.submodule && <FolderGit2 size={14} aria-label={t('子模块', 'Submodule')} />}<span>{file.path}</span><b data-status={file.status} aria-label={statusLabel(file.status)}>{file.status}</b>
        </button>
        <div className="git-file-tools">
          {canApplyFileAction('discardFile', file) && <button type="button" disabled={busy} title={t('丢弃更改', 'Discard changes')} aria-label={t('丢弃更改 · ', 'Discard changes · ') + file.path} onClick={() => apply('discardFile', file)}><Undo2 size={14} /></button>}
          {canApplyFileAction(indexAction(file), file) && <button type="button" disabled={busy} title={indexLabel(file)} aria-label={indexLabel(file) + ' · ' + file.path} onClick={() => apply(indexAction(file), file)}><IndexIcon size={15} /></button>}
        </div>
      </div>)}
    </section>
  })}</div>{menu && menuFile && <WorkspaceMenu x={menu.x} y={menu.y} label={t('Git 文件操作', 'Git file actions')} onClose={() => setMenu(null)} items={[
    { label: t('查看差异', 'View diff'), action: () => select(menuFile) },
    { label: indexLabel(menuFile), action: () => apply(indexAction(menuFile), menuFile), disabled: busy || !canApplyFileAction(indexAction(menuFile), menuFile) },
    ...(canApplyFileAction('discardFile', menuFile) ? [{ label: t('丢弃更改', 'Discard changes'), shortcut: 'Delete', action: () => apply('discardFile', menuFile), disabled: busy }] : []),
  ]} />}</div>
}

function DiffImage({ image }: { image: GitDiffImage }) {
  const [failed, setFailed] = useState(false)
  const label = image.side === 'before' ? t('更改前', 'Before') : t('更改后', 'After')
  return <figure><figcaption>{label}</figcaption>
    {failed ? <p className="git-note">{t('无法预览图片', 'Image preview unavailable')}</p> : <img src={image.url} alt={label + t('的图片', ' image')} onError={() => setFailed(true)} />}
  </figure>
}

function Diff({ diff, path }: { diff: GitSnapshot['diff']; path: string }) {
  return <>{diff?.patch ? <DiffPatch patch={diff.patch} path={path} /> : <p className="git-note">{diff?.note ?? t('正在读取差异…', 'Loading diff…')}</p>}
    {diff?.images && <div className="git-diff-images">{diff.images.map(image => <DiffImage key={image.side + image.url} image={image} />)}</div>}
  </>
}

async function request(data: object, signal?: AbortSignal): Promise<GitSnapshot> {
  const response = await fetch('/api/workspaces/git-changes', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data), signal })
  const result = await response.json()
  if (!response.ok) throw new Error(result.error || t('Git 操作失败。', 'Git operation failed.'))
  return result
}

function GitPanelFrame({ branch, behind, children }: { branch?: string; behind: number; children: ReactNode }) {
  const panel = usePanelExpansion('git')
  return <WorkspacePanel className="mgr-git" label={t('源代码', 'Source Code')} icon={GitBranch} {...panel} detail={branch}
    title={!panel.expanded && behind > 0 ? t(`源代码 · 待拉取 ${behind}`, `Source Code · ${behind} to pull`) : undefined}>
    {children}
  </WorkspacePanel>
}

type GitSession = { commit: (text: string) => Promise<void>; modelChoice?: import('../shared/manager-models').ManagerChoice; available: boolean }

function useGitRepository(workspacePath: string, session: GitSession, submodule = false) {
  const cacheKey = JSON.stringify([workspacePath, submodule])
  const [selected, select] = useState<GitSelection | null>(null)
  const [view, setView] = useState<{ snapshot: GitSnapshot; forSelection: GitSelection | null }>(() => ({
    snapshot: repositorySnapshots.get(cacheKey) ?? empty, forSelection: null,
  }))
  function updateSnapshot(snapshot: GitSnapshot) {
    const { diff: _diff, ...list } = snapshot
    repositorySnapshots.set(cacheKey, list)
    setView({ snapshot, forSelection: selected })
  }
  const [editing, edit] = useState(false)
  const [review, setReview] = useState<DiscardReview | null>(null)
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState('')
  const [readFailed, setReadFailed] = useState(false)
  const lock = useRef(false)
  const lifetime = useRef<AbortController | null>(null)
  useLayoutEffect(() => {
    const controller = new AbortController()
    lifetime.current = controller
    return () => controller.abort()
  }, [cacheKey])
  const [notice, setNotice] = useState('')
  useEffect(() => {
    if (!notice) return
    const timer = setTimeout(() => setNotice(''), 5000)
    return () => clearTimeout(timer)
  }, [notice])
  useEffect(() => {
    if (!workspacePath || busy) return
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    let previous = ''
    async function refresh() {
      try {
        const snapshot = await request({ workspacePath, submodule, panel: true, ...selected }, controller.signal)
        const text = JSON.stringify(snapshot)
        if (lock.current || controller.signal.aborted) return
        setReadFailed(false)
        if (text === previous) return
        previous = text
        updateSnapshot(snapshot)
        if (selected && !snapshot.diff) select(null)
        if (!snapshot.entries.length) edit(false)
        setReview(current => current && !matchesReview(current, snapshot) ? null : current)
      } catch {
        if (!controller.signal.aborted) {
          setReadFailed(true)
          if (selected) setView(current => {
            if (current.forSelection === selected && current.snapshot.diff) return current
            return {
              forSelection: selected,
              snapshot: { ...current.snapshot, diff: { note: t('暂时无法读取此差异', 'Diff temporarily unavailable') } },
            }
          })
        }
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(refresh, document.hidden ? 6000 : 1500)
      }
    }
    void refresh()
    return () => { controller.abort(); clearTimeout(timer) }
  }, [workspacePath, submodule, selected, busy])

  const { entries, diff, ahead, behind = 0, branch, detachedHead } = view.snapshot
  const pullHint = behind > 0 ? t(`待拉取 ${behind} 个提交`, `${behind} commits to pull`) : ''
  const visible = !!(entries.length || ahead || pullHint || busy || notice || error)
  const hasChanges = entries.length > 0
  const scope = commitScope(entries)
  const discardable = discardScope(entries)
  async function act(action: GitAction, file?: GitChange) {
    const discarding = action === 'discard' || action === 'discardFile'
    if (lock.current || (discarding && review?.action !== action)) return
    lock.current = true
    setError('')
    setNotice('')
    try {
      const input = discarding && review ? review : { branch, detachedHead, scope: file ? [file] : scope }
      setReview(null)
      if (action === 'commit' || (action === 'message' && readCommitOption('autoCommitAfterGenerate'))) {
        if (!branch) throw new Error(t('请选择分支', 'Select a branch'))
        setBusy('commit')
        const text = commitTurnText(readCommitOption('autoPushAfterCommit'))
        const signal = lifetime.current!.signal
        await request({ workspacePath, submodule, branch, scope, action: 'reviewCommit' }, signal)
        signal.throwIfAborted()
        await session.commit(text)
        edit(false); setMessage('')
        return
      }
      setBusy(action)
      const snapshot = await request({ workspacePath, submodule, ...input, ahead, message, ...selected, action,
        ...(action === 'message' && { modelChoice: session.modelChoice }) })
      updateSnapshot(snapshot)
      if (action === 'reviewDiscardFile' && file) {
        if (!snapshot.discardVersion) throw new Error(t('无法确认文件版本，请重新选择。', 'Could not verify the file version. Select the file again.'))
        setReview({ action: 'discardFile', branch: snapshot.branch, detachedHead: snapshot.detachedHead,
          scope: [file], discardVersion: snapshot.discardVersion })
      } else if (action === 'message') {
        if (!snapshot.message?.trim()) throw new Error(t('生成的提交说明为空', 'The generated commit message is empty'))
        setMessage(snapshot.message)
      } else if (action === 'discard' || action === 'discardFile') {
        if (!snapshot.entries.length) edit(false)
        if (selected && !snapshot.diff) select(null)
        setNotice(action === 'discard' ? t('已丢弃 Git 工作区改动', 'Git working tree changes discarded') : t('已丢弃文件更改', 'File changes discarded'))
        window.dispatchEvent(new CustomEvent('workspace-files-changed', { detail: workspacePath }))
      } else if (action === 'stage' || action === 'unstage') {
        setNotice(action === 'stage' ? t('已暂存', 'Staged') : t('已取消暂存', 'Unstaged'))
      } else {
        edit(false); setMessage('')
        setNotice(t('已推送', 'Pushed'))
      }
    } catch (cause) {
      setBusy('refresh')
      setNotice('')
      setError(cause instanceof Error ? cause.message : t('Git 操作失败。', 'Git operation failed.'))
      try {
        const snapshot = await request({ workspacePath, submodule, panel: true, ...selected })
        updateSnapshot(snapshot)
        if (!snapshot.entries.length) edit(false)
      } catch { /* The regular refresh will retry. */ }
    } finally {
      lock.current = false
      setBusy('')
    }
  }
  function openCommit() {
    edit(true)
    if (!message.trim() && readCommitOption('autoGenerateCommitMessage')) void act('message')
  }
  function isSelected(item: GitChange) { return item.group === selected?.group && item.path === selected.path }
  const active = entries.find(isSelected)
  const writeLabel = busy === 'commit' ? t('提交中…', 'Committing…') : busy === 'push' ? t('推送中…', 'Pushing…') : ''
  const canCommit = scope.length > 0
  const showEditor = editing && canCommit
  const primaryLabel = showEditor ? t('确认提交', 'Confirm commit') : canCommit ? t('提交', 'Commit') : t(`推送（${ahead}）`, `Push (${ahead})`)
  const primaryAction = showEditor ? () => act('commit') : canCommit ? openCommit : () => act('push')
  const content = <>
      {hasChanges && <GitFiles entries={entries} busy={!!busy} select={select} apply={(action, file) => {
        void act(action === 'discardFile' ? 'reviewDiscardFile' : action, file)
      }} />}
      {active && view.forSelection === selected && diff && <PreviewModal title={groupLabel(active.group) + ' · ' + active.path} onClose={() => select(null)}>
        <Diff path={active.path} diff={diff} />
      </PreviewModal>}
      {review && <DiscardDialog review={review} onClose={() => setReview(null)} confirm={() => void act(review.action)} />}
      <footer className="git-actions" aria-busy={!!busy}>
        {pullHint && <p role="status">{pullHint}</p>}
        {error && <p role="alert">{error}</p>}
        {notice && <p role="status">{notice}</p>}
        {showEditor && <>
          <strong>{scope[0]?.group === 'staged' ? t('提交暂存版本', 'Commit staged changes') : t('提交工作区版本', 'Commit working tree changes')} · {scope.length}{t(' 个文件', ' files')}</strong>
          <ul>{scope.map(file => <li key={file.path}>{file.from && file.from + ' → '}{file.path}</li>)}</ul>
          <textarea autoFocus aria-label={t('提交说明', 'Commit message')} placeholder={t('提交说明', 'Commit message')} value={message} disabled={!!busy} onChange={e => setMessage(e.target.value)}
            onKeyDown={event => {
              if (session.available && (event.metaKey || event.ctrlKey) && event.key === 'Enter' && !event.nativeEvent.isComposing && message.trim() && branch) {
                event.preventDefault(); void act('commit')
              }
            }} />
          <div><button type="button" disabled={!!busy || !session.available} onClick={() => act('message')}>{busy === 'message' ? t('生成中…', 'Generating…') : t('生成说明', 'Generate message')}</button>{!busy && <button type="button" disabled={!!busy} onClick={() => { edit(false); setError('') }}>{t('取消', 'Cancel')}</button>}</div>
        </>}
        {(canCommit || ahead || writeLabel) ? <div className="git-action-row">
          {canCommit && <button type="button" title={t('丢弃全部改动', 'Discard all changes')} disabled={!!busy || !discardable.length} onClick={() => setReview({ action: 'discard', branch, detachedHead, scope: discardable })}>
            {busy === 'discard' ? t('丢弃中…', 'Discarding…') : t('全部丢弃', 'Discard all')}
          </button>}
          <button type="button" className="git-primary" disabled={!!busy || (canCommit && !session.available) || !branch || (showEditor && !message.trim())} title={branch || t('当前 HEAD 未关联分支', 'HEAD is detached')} onClick={primaryAction}>
            {writeLabel || primaryLabel}
          </button>
        </div> : null}
      </footer>
    </>
  const emptyLabel = !workspacePath ? t('请先选择工作区', 'Select a workspace first') : readFailed ? t('暂时无法读取仓库', 'Repository temporarily unavailable')
    : view.snapshot === empty ? t('正在读取…', 'Loading…') : branch || view.snapshot.detachedHead ? t('没有更改', 'No changes') : t('当前目录不是 Git 仓库', 'This directory is not a Git repository')
  return { snapshot: view.snapshot, content: visible ? content : <p className="git-note">{emptyLabel}</p> }
}

type RepositoryView = ReturnType<typeof useGitRepository>

function RepositorySection({ path, submodule, repository }: { path: string; submodule?: boolean; repository: RepositoryView }) {
  const [open, setOpen] = useState(true)
  const { branch, detachedHead } = repository.snapshot
  const Icon = submodule ? FolderGit2 : BookMarked
  return <section className="git-repository" aria-label={path}>
    <button type="button" className="git-repository-heading" aria-expanded={open} title={path} onClick={() => setOpen(!open)}>
      <ChevronDown size={13} /><Icon size={15} aria-label={submodule ? t('子模块', 'Submodule') : t('主仓库', 'Main repository')} />
      <strong>{path}</strong>
      <small title={branch ?? detachedHead}>{branch ?? detachedHead?.slice(0, 7)}</small>
    </button>
    {open && repository.content}
  </section>
}

function SubmoduleSection({ workspacePath, path, session }: { workspacePath: string; path: string; session: GitSession }) {
  const repository = useGitRepository(workspacePath.replace(/[\\/]$/, '') + '/' + path, session, true)
  return <RepositorySection path={path} submodule repository={repository} />
}

export function ManagerGitPanel({ workspacePath, session }: { workspacePath: string; session: GitSession }) {
  const repository = useGitRepository(workspacePath, session)
  const { submodules, branch, behind = 0 } = repository.snapshot
  const repositories = useGitScrollRef()
  const multiple = !!submodules?.length
  const name = workspacePath.split(/[\\/]/).filter(Boolean).at(-1) ?? workspacePath
  return <GitPanelFrame branch={multiple ? undefined : branch} behind={multiple ? 0 : behind}>
    {multiple ? <div className="git-repositories" ref={repositories}>
      <div className="git-scroll-content">
        <RepositorySection path={name} repository={repository} />
        {submodules.map(path => <SubmoduleSection session={session} key={path} workspacePath={workspacePath} path={path} />)}
      </div>
    </div> : repository.content}
  </GitPanelFrame>
}
