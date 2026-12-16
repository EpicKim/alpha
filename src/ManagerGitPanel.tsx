import { t } from './locale'
import { DiffPatch } from './DiffPatch'
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent, type ReactNode } from 'react'
import { BookMarked, ChevronDown, FolderGit2, GitBranch, Minus, Plus, Undo2 } from 'lucide-react'
import { canApplyFileAction, commitScope, discardPaths, discardScope, type GitChange, type GitDiffMedia, type GitFileAction, type GitGroup, type GitSelection, type GitSnapshot as BaseSnapshot } from '../shared/git-changes'
import { readCommitOption } from './commit-preference'
import type { GitAction } from './git-action-flow'
import { Modal, PreviewModal } from './ui'
import { api } from './workspace'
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
type GitSnapshot = BaseSnapshot & { pullTarget?: string }
const empty: GitSnapshot = { entries: [] }
// Restore the last list immediately when returning to a workspace, then refresh it.
const repositorySnapshots = new Map<string, GitSnapshot>()
const repositoryActions = new Map<string, { busy: string; error: string }>()
const idle = { busy: '', error: '' }
const repositoryListeners = new Set<() => void>()
function subscribeRepository(listener: () => void) {
  repositoryListeners.add(listener)
  return () => { repositoryListeners.delete(listener) }
}
function setAction(key: string, busy: string, error = '') {
  if (busy || error) repositoryActions.set(key, { busy, error })
  else repositoryActions.delete(key)
  for (const notify of repositoryListeners) notify()
}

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

function finderItem(workspacePath: string, path?: string) {
  return { label: t('在 Finder 中显示', 'Reveal in Finder'), action: async () => {
    try { await api('/workspaces/reveal', 'POST', { workspacePath, path }) }
    catch (cause) { window.alert(cause instanceof Error ? cause.message : t('无法打开 Finder', 'Could not open Finder')) }
  } }
}

function GitFiles({ workspacePath, entries, busy, select, apply }: {
  workspacePath: string; entries: GitChange[]; busy: boolean; select: (file: GitChange) => void; apply: (action: GitFileAction, file: GitChange) => void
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
  const canReveal = menuFile && /Mac/i.test(navigator.platform) && menuFile.status !== 'D' &&
    !entries.some(file => file.path === menuFile.path && file.group === 'unstaged' && file.status === 'D')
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
    ...(canReveal ? [finderItem(workspacePath, menuFile.path)] : []),
    { label: indexLabel(menuFile), action: () => apply(indexAction(menuFile), menuFile), disabled: busy || !canApplyFileAction(indexAction(menuFile), menuFile) },
    ...(canApplyFileAction('discardFile', menuFile) ? [{ label: t('丢弃更改', 'Discard changes'), shortcut: 'Delete', action: () => apply('discardFile', menuFile), disabled: busy }] : []),
  ]} />}</div>
}

function MediaPreview({ media }: { media: GitDiffMedia }) {
  const [failed, setFailed] = useState(false)
  const label = media.side === 'before' ? t('更改前', 'Before') : t('更改后', 'After')
  const props = { src: media.url, onError: () => setFailed(true) }
  const Player = media.kind === 'video' ? 'video' : 'audio'
  return <figure><figcaption>{label}</figcaption>
    {failed ? <p className="git-note">{t('无法预览此资源', 'Preview unavailable')}</p>
      : media.kind === 'image' ? <img {...props} alt={label} />
      : <Player {...props} controls preload="metadata" aria-label={label} />}
  </figure>
}

function Diff({ diff, path }: { diff: GitSnapshot['diff']; path: string }) {
  return <>{diff?.patch ? <DiffPatch patch={diff.patch} path={path} /> : <p className="git-note">{diff?.note ?? t('正在读取差异…', 'Loading diff…')}</p>}
    {diff?.media && <div className="git-diff-media">{diff.media.map(item => <MediaPreview key={item.side + item.url} media={item} />)}</div>}
  </>
}

async function request(data: object, signal?: AbortSignal): Promise<GitSnapshot> {
  const response = await fetch('/api/workspaces/git-changes', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data), signal })
  const result = await response.json()
  if (!response.ok) throw new Error(result.error || t('Git 操作失败。', 'Git operation failed.'))
  return result
}

function GitPanelFrame({ workspacePath, branch, behind, children }: { workspacePath: string; branch?: string; behind: number; children: ReactNode }) {
  const panel = usePanelExpansion('git')
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null)
  return <><WorkspacePanel className="mgr-git" label={t('源代码', 'Source Code')} icon={GitBranch} {...panel} detail={branch}
    onHeadingContextMenu={workspacePath && /Mac/i.test(navigator.platform) ? setMenu : undefined}
    title={!panel.expanded && behind > 0 ? t(`源代码 · 待拉取 ${behind}`, `Source Code · ${behind} to pull`) : undefined}>
    {children}
  </WorkspacePanel>
    {menu && <WorkspaceMenu {...menu} label={t('源代码', 'Source Code')} items={[finderItem(workspacePath)]} onClose={() => setMenu(null)} />}
  </>
}

type GitSession = { modelChoice?: import('../shared/manager-models').ManagerChoice; available: boolean }

function useGitRepository(workspacePath: string, session: GitSession, submodule = false) {
  const cacheKey = JSON.stringify([workspacePath, submodule])
  const [selected, select] = useState<GitSelection | null>(null)
  const snapshot = useSyncExternalStore(subscribeRepository, () => repositorySnapshots.get(cacheKey) ?? empty)
  const [preview, setPreview] = useState<{ selection: GitSelection | null; diff: GitSnapshot['diff'] } | null>(null)
  function updateSnapshot(snapshot: GitSnapshot) {
    const { diff, ...list } = snapshot
    repositorySnapshots.set(cacheKey, list)
    for (const notify of repositoryListeners) notify()
    setPreview(diff ? { selection: selected, diff } : null)
  }
  const [review, setReview] = useState<DiscardReview | null>(null)
  const { busy, error } = useSyncExternalStore(subscribeRepository, () => repositoryActions.get(cacheKey) ?? idle)
  const [readFailed, setReadFailed] = useState(false)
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
        const snapshot = await request({ workspacePath, submodule, panel: true, checkRemote: !document.hidden, ...selected }, controller.signal)
        const text = JSON.stringify(snapshot)
        if (repositoryActions.get(cacheKey)?.busy || controller.signal.aborted) return
        setReadFailed(false)
        if (text === previous) return
        previous = text
        updateSnapshot(snapshot)
        if (selected && !snapshot.diff) select(null)
        setReview(current => current && !matchesReview(current, snapshot) ? null : current)
      } catch {
        if (!controller.signal.aborted) {
          setReadFailed(true)
          if (selected) setPreview(current => current?.selection === selected ? current : {
            selection: selected, diff: { note: t('暂时无法读取此差异', 'Diff temporarily unavailable') },
          })
        }
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(refresh, document.hidden ? 6000 : 1500)
      }
    }
    void refresh()
    return () => { controller.abort(); clearTimeout(timer) }
  }, [workspacePath, submodule, selected, busy])

  const { entries, ahead, behind = 0, pullTarget, branch, detachedHead } = snapshot
  const pullHint = behind > 0 ? `pull(${behind})` : ''
  const visible = !!(entries.length || ahead || pullHint || busy || notice || error)
  const hasChanges = entries.length > 0
  const scope = commitScope(entries)
  const discardable = discardScope(entries)
  async function act(action: GitAction, file?: GitChange) {
    const discarding = action === 'discard' || action === 'discardFile'
    if (repositoryActions.get(cacheKey)?.busy || (discarding && review?.action !== action)) return
    setAction(cacheKey, action)
    let failure = ''
    setNotice('')
    try {
      const input = discarding && review ? review : { branch, detachedHead, scope: file ? [file] : scope }
      setReview(null)
      if (action === 'commit') {
        if (!branch) throw new Error(t('请选择分支', 'Select a branch'))
        const push = readCommitOption('autoPushAfterCommit')
        const repo = { workspacePath, submodule, branch, scope }
        await request({ ...repo, action: 'reviewCommit' })
        const { message } = await request({ ...repo, action: 'message', modelChoice: session.modelChoice })
        if (!message?.trim()) throw new Error(t('未能生成提交说明。', 'Could not generate a commit message.'))
        const snapshot = await request({ ...repo, action: 'commit', message })
        updateSnapshot(snapshot)
        if (push && snapshot.ahead && !snapshot.behind && snapshot.branch === branch) {
          setAction(cacheKey, 'push')
          updateSnapshot(await request({ workspacePath, submodule, branch, action: 'push', ahead: snapshot.ahead }))
        }
        return
      }
      const snapshot = await request({ workspacePath, submodule, ...input, ahead, ...selected, action,
        ...(action === 'pull' && { behind, pullTarget }) })
      updateSnapshot(snapshot)
      if (action === 'reviewDiscardFile' && file) {
        if (!snapshot.discardVersion) throw new Error(t('无法确认文件版本，请重新选择。', 'Could not verify the file version. Select the file again.'))
        setReview({ action: 'discardFile', branch: snapshot.branch, detachedHead: snapshot.detachedHead,
          scope: [file], discardVersion: snapshot.discardVersion })
      } else if (action === 'discard' || action === 'discardFile') {
        if (selected && !snapshot.diff) select(null)
        setNotice(action === 'discard' ? t('已丢弃 Git 工作区改动', 'Git working tree changes discarded') : t('已丢弃文件更改', 'File changes discarded'))
        window.dispatchEvent(new CustomEvent('workspace-files-changed', { detail: workspacePath }))
      } else if (action === 'pull') {
        window.dispatchEvent(new CustomEvent('workspace-files-changed', { detail: workspacePath }))
      } else if (action === 'stage' || action === 'unstage') {
        setNotice(action === 'stage' ? t('已暂存', 'Staged') : t('已取消暂存', 'Unstaged'))
      }
    } catch (cause) {
      setNotice('')
      failure = cause instanceof Error ? cause.message : t('Git 操作失败。', 'Git operation failed.')
      setAction(cacheKey, 'refresh', failure)
      try {
        const snapshot = await request({ workspacePath, submodule, panel: true, ...selected })
        updateSnapshot(snapshot)
      } catch { /* The regular refresh will retry. */ }
    } finally {
      setAction(cacheKey, '', failure)
    }
  }
  function isSelected(item: GitChange) { return item.group === selected?.group && item.path === selected.path }
  const active = entries.find(isSelected)
  const writeLabel = busy === 'commit' ? t('提交中…', 'Committing…') : busy === 'push' ? t('推送中…', 'Pushing…') : ''
  const canCommit = scope.length > 0
  const canPull = !ahead && behind > 0 && !!pullTarget
  const primaryLabel = canCommit ? t('提交', 'Commit') : t(`推送（${ahead}）`, `Push (${ahead})`)
  const primaryAction = () => act(canCommit ? 'commit' : 'push')
  const content = <>
      {hasChanges && <GitFiles workspacePath={workspacePath} entries={entries} busy={!!busy} select={select} apply={(action, file) => {
        void act(action === 'discardFile' ? 'reviewDiscardFile' : action, file)
      }} />}
      {active && preview?.selection === selected && preview?.diff && <PreviewModal title={groupLabel(active.group) + ' · ' + active.path} onClose={() => select(null)}>
        <Diff path={active.path} diff={preview.diff} />
      </PreviewModal>}
      {review && <DiscardDialog review={review} onClose={() => setReview(null)} confirm={() => void act(review.action)} />}
      <footer className="git-actions" aria-busy={!!busy}>
        {pullHint && !canPull && <p role="status">{pullHint}</p>}
        {error && <p role="alert">{error}</p>}
        {notice && <p role="status">{notice}</p>}
        {(canCommit || ahead || canPull || writeLabel) ? <div className="git-action-row">
          {canCommit && <button type="button" title={t('丢弃全部改动', 'Discard all changes')} disabled={!!busy || !discardable.length} onClick={() => setReview({ action: 'discard', branch, detachedHead, scope: discardable })}>
            {busy === 'discard' ? t('丢弃中…', 'Discarding…') : t('全部丢弃', 'Discard all')}
          </button>}
          {canPull && <button type="button" className={canCommit ? 'git-pull' : 'git-primary'} disabled={!!busy || !branch} onClick={() => act('pull')}>
            {busy === 'pull' ? t('拉取中…', 'Pulling…') : pullHint}
          </button>}
          {(canCommit || ahead || writeLabel) ? <button type="button" className="git-primary" disabled={!!busy || (canCommit && !session.available) || !branch} title={branch || t('当前 HEAD 未关联分支', 'HEAD is detached')} onClick={primaryAction}>
            {writeLabel || primaryLabel}
          </button> : null}
        </div> : null}
      </footer>
    </>
  const emptyLabel = !workspacePath ? t('请先选择工作区', 'Select a workspace first') : readFailed ? t('暂时无法读取仓库', 'Repository temporarily unavailable')
    : snapshot === empty ? t('正在读取…', 'Loading…') : branch || detachedHead ? t('没有更改', 'No changes') : t('当前目录不是 Git 仓库', 'This directory is not a Git repository')
  return { snapshot, content: visible ? content : <p className="git-note">{emptyLabel}</p> }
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
  return <GitPanelFrame workspacePath={workspacePath} branch={multiple ? undefined : branch} behind={multiple ? 0 : behind}>
    {multiple ? <div className="git-repositories" ref={repositories}>
      <div className="git-scroll-content">
        <RepositorySection path={name} repository={repository} />
        {submodules.map(path => <SubmoduleSection session={session} key={path} workspacePath={workspacePath} path={path} />)}
      </div>
    </div> : repository.content}
  </GitPanelFrame>
}
