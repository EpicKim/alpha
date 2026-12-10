import { scheduleScope } from '../shared/schedule'
import { subscribePreferences } from './client-preferences'
import { getLanguage, t } from './locale'
import type { ManagerSummary } from '../shared/manager'
import { Activity, useSyncExternalStore, useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import {
  ArrowLeft,
  Blocks,
  Check,
  CheckCheck,
  CircleHelp,
  CircleX,
  FilePenLine,
  GitBranch,
  Hand,
  History,
  Layers3,
  Maximize2,
  MessageSquare,
  Minimize2,
  MousePointer2,
  Play,
  Puzzle,
  Plus,
  SlidersHorizontal,
  ToggleRight,
  UserRound,
  Workflow as FlowIcon,
  X,
} from 'lucide-react'
import type { Discovery, Edge, Run, Workflow } from '../shared/types'
import type { Viewport } from '@xyflow/react'
import { workflowSubagentAlias } from '../shared/agent-alias'
import Canvas from './Canvas'
import { FileAccessDialog } from './FileAccessDialog'
import { api, useWorkspace } from './workspace'
import { Modal } from './ui'
import { EdgeForm, Form, RunForm, NodeForm, WorkflowForm } from './forms'
import { AgentsPage, Library, RunDetails, RunList } from './pages'
import ManagerPage, { moveChatSelection } from './ManagerPage'
import { WorkspaceRail } from './WorkspacePicker'
import { UserAvatar, UserProfile } from './UserProfile'
import { withWorkspacePaths, selectWorkspace, moveWorkspace, removeWorkspace, restoreWorkspace, workspaceKey, type WorkspaceHistory } from './manager-workspaces'
import { syncWorkspaceHistory } from './workspace-history-sync'
import { MemoryPage } from './MemoryPage'
import { SkillsPage } from './SkillsPage'
import { CapabilitiesPage } from './CapabilitiesPage'
import { ManagerSettingsPage } from './ManagerSettingsPage'
import './agent-markdown.css'
import './agent-transcript.css'
import './file-access.css'

type Dialog =
  | { kind: 'create' | 'edit' | 'run' | 'help' }
  | { kind: 'delete-workflow'; target: Pick<Workflow, 'id' | 'name'> }
  | { kind: 'node' | 'edge' | 'delete-node' | 'delete-edge' | 'run-detail'; id: string }
type Tab = 'canvas' | 'history'

const getRoute = () => {
  const path = location.hash.replace(/^#\/?/, '')
  if (path === 'settings/providers') return 'providers'
  return path === 'agents' ? 'providers' : path || 'manager'
}

function SidebarTab({ active, children }: { active: boolean; children: ReactNode }) {
  const [visited, setVisited] = useState(active)
  if (active && !visited) setVisited(true)
  if (!active && !visited) return null
  return <Activity mode={active ? 'visible' : 'hidden'}>{children}</Activity>
}

export default function App() {
  const language = useSyncExternalStore(subscribePreferences, getLanguage)
  useLayoutEffect(() => { document.documentElement.lang = language }, [language])
  const nav = [
    { path: 'profile', title: t('个人资料', 'Profile'), icon: UserRound },
    { path: 'manager', title: t('对话', 'Chats'), icon: MessageSquare },
    { path: 'workflows', title: t('工作流', 'Workflows'), icon: Layers3 },
    { path: 'providers', title: t('供应商', 'Providers'), icon: Blocks },
    { path: 'memory', title: t('记忆', 'Memory'), icon: FilePenLine },
    { path: 'skills', title: 'Skills', icon: Puzzle },
    { path: 'capabilities', title: t('能力', 'Capabilities'), icon: ToggleRight },
    { path: 'manager-settings', title: t('通用', 'General'), icon: SlidersHorizontal },
  ]
  const [route, setRoute] = useState(getRoute)
  const [summaries, setSummaries] = useState<ManagerSummary[] | null>(null)
  const [agentDetail, setAgentDetail] = useState<string | null>(null)
  const [workspaceHistory, setWorkspaceHistory] = useState<WorkspaceHistory>({ current: '', paths: [] })
  const [arrivingProjects, setArrivingProjects] = useState<string[]>([])
  const projectPath = workspaceHistory.current === scheduleScope ? '' : workspaceHistory.current
  const ws = useWorkspace(projectPath, route)
  function applyWorkspaceHistory(next: WorkspaceHistory) {
    if (next.current !== workspaceHistory.current) {
      setWorkflowRoute('workflows')
      setLibrarySearch('')
    }
    setWorkspaceHistory(next)
    setArrivingProjects(current => {
      const remaining = current.filter(key => next.paths.some(path => workspaceKey(path) === key))
      return remaining.length === current.length ? current : remaining
    })
  }
  const historyQueue = useRef(Promise.resolve())
  const historyBusy = useRef(0)
  const selectedWorkspace = useRef<string | undefined>(undefined)
  function changeWorkspaceHistory(update?: (state: WorkspaceHistory) => WorkspaceHistory, options: { select?: boolean; message?: string } = {}) {
    if (!update && historyBusy.current) return
    historyBusy.current++
    historyQueue.current = historyQueue.current.then(async () => {
      const { next, sharedPaths } = await syncWorkspaceHistory(selectedWorkspace.current, update, options.select)
      receiveHistory(next, selectedWorkspace.current === undefined ? [] : sharedPaths)
      selectedWorkspace.current = next.current
      if (options.message) notify(options.message)
    }).catch(error => ws.setError(error.message)).finally(() => { historyBusy.current-- })
  }
  function purgeTrash(paths: string[], deleteDirectories: boolean) {
    historyBusy.current++
    const result = historyQueue.current.then(async () => {
      const { history } = await api<{ history: WorkspaceHistory }>('/workspaces/trash/delete', 'POST', { paths, deleteDirectories })
      receiveHistory(withWorkspacePaths({ ...history, current: selectedWorkspace.current ?? history.current }, history.paths), [])
    }).finally(() => { historyBusy.current-- })
    historyQueue.current = result.catch(() => {})
    return result
  }
  function renameWorkspace(path: string, name: string) {
    historyBusy.current++
    const result = historyQueue.current.then(async () => {
      const { workspacePath, history } = await api<{ workspacePath: string; revision: number; history: WorkspaceHistory }>('/workspaces/rename', 'POST', { workspacePath: path, name })
      const source = workspaceKey(path)
      const moved = (item: string) => {
        const key = workspaceKey(item)
        return key === source ? workspacePath : key.startsWith(source + '/') ? workspacePath + item.slice(path.replace(/[\\/]+$/, '').length) : item
      }
      for (const oldPath of workspaceHistory.paths) {
        const newPath = moved(oldPath)
        if (oldPath !== newPath) moveChatSelection(oldPath, newPath)
      }
      const next = withWorkspacePaths({ ...history, current: moved(selectedWorkspace.current ?? history.current) }, history.paths)
      selectedWorkspace.current = next.current
      setSummaries(items => items?.map(item => item.workspacePath ? { ...item, workspacePath: moved(item.workspacePath) } : item) ?? null)
      setAgentDetail(detail => detail === null ? null : moved(detail))
      receiveHistory(next, [])
      notify(t('Agent 已重命名', 'Agent renamed'))
    }).finally(() => { historyBusy.current-- })
    historyQueue.current = result.catch(() => {}) // The dialog displays errors; keep subsequent history operations running.
    return result
  }
  const receiveHistory = useEffectEvent((next: WorkspaceHistory, sharedPaths: string[]) => {
    if (JSON.stringify(next) === JSON.stringify(workspaceHistory)) return
    if (sharedPaths.length) {
      const existing = new Set(workspaceHistory.paths.map(workspaceKey))
      const added = sharedPaths.map(workspaceKey).filter(key => !existing.has(key))
      if (added.length) setArrivingProjects(current => [...new Set([...current, ...added])])
    }
    applyWorkspaceHistory(next)
  })
  const refreshHistory = useEffectEvent(() => changeWorkspaceHistory())
  useEffect(() => {
    const refresh = () => { if (!document.hidden) refreshHistory() }
    refresh()
    const timer = window.setInterval(refresh, 3000)
    window.addEventListener('focus', refresh)
    document.addEventListener('visibilitychange', refresh)
    return () => {
      clearInterval(timer)
      window.removeEventListener('focus', refresh)
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [])
  const [dialog, setDialog] = useState<Dialog | null>(null)
  const deleting = useRef(false)
  const [tab, setTab] = useState<Tab>('canvas')
  const [workflowRoute, setWorkflowRoute] = useState('workflows')
  const [librarySearch, setLibrarySearch] = useState('')
  const [canvasViewport, setCanvasViewport] = useState<Viewport>()
  const [mode, setMode] = useState<'select' | 'pan'>('select')
  const [expanded, setExpanded] = useState(false)
  const [toast, setToast] = useState<{ message: string; id: number } | null>(null)
  const seenStartupImport = useRef('')
  const toastTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const currentId = route.startsWith('w/') ? route.slice(2) : undefined
  const loading = !ws.ready || (!!currentId && !ws.workflowsReady)
  const workflow = currentId ? ws.workflows.find((w) => w.id === currentId) : ws.workflows[0]
  const missingWorkflow = !!currentId && ws.workflowsReady && !workflow
  const editor = route.startsWith('w/') && !!workflow
  const page = route === 'settings/permissions' ? 'manager-settings' : editor ? 'editor' : nav.some((item) => item.path === route) ? route : 'workflows'
  const active = page === 'editor' ? 'workflows' : page
  const workflowLocation = missingWorkflow ? 'workflows'
    : (editor && currentId) || route === 'runs' || route === 'workflows' ? route : undefined
  if (workflowLocation && workflowLocation !== workflowRoute) {
    setWorkflowRoute(workflowLocation)
    setTab('canvas')
    setMode('select')
    setExpanded(false)
    setCanvasViewport(undefined)
  }
  const scrollPositions = useRef(new Map<string, number>())
  const close = () => setDialog(null)
  useEffect(() => {
    const change = () => {
      scrollPositions.current.set(route, window.scrollY)
      setRoute(getRoute())
      setDialog(null)
    }
    window.addEventListener('hashchange', change)
    return () => window.removeEventListener('hashchange', change)
  }, [route])
  useLayoutEffect(() => {
    if (!loading) window.scrollTo(0, scrollPositions.current.get(route) ?? 0)
  }, [route, loading])
  useEffect(() => {
    const esc = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !dialog) {
        if (editor) setExpanded(false)
      }
    }
    window.addEventListener('keydown', esc)
    return () => window.removeEventListener('keydown', esc)
  }, [dialog, editor])
  function go(path: string) {
    close()
    if (path === route) return
    location.hash = '/' + path
  }
  function notify(message: string) {
    clearTimeout(toastTimer.current)
    setToast(previous => ({ message, id: (previous?.id ?? 0) + 1 }))
    toastTimer.current = setTimeout(() => setToast(null), 3800)
  }
  useEffect(() => {
    const imported = ws.agents?.startupImport
    if (!imported || seenStartupImport.current === imported.id) return
    seenStartupImport.current = imported.id
    try {
      if (localStorage.getItem('alpha.startupImport') === imported.id) return
      localStorage.setItem('alpha.startupImport', imported.id)
    } catch { /* The in-memory ID still deduplicates refreshes. */ }
    const names = imported.sources.map(id => ws.agents?.sources.find(source => source.id === id)?.name ?? id)
    notify(t('已自动导入 ', 'Automatically imported ') + names.join(t('、', ', ')))
  }, [ws.agents])
  function askDelete({ id, name }: Workflow) {
    setDialog({ kind: 'delete-workflow', target: { id, name } })
  }
  async function change(fn: (w: Workflow) => Workflow, message?: string) {
    if (!workflow) throw new Error(t('请选择工作流。', 'Select a workflow.'))
    await ws.change(workflow.id, fn)
    if (message) notify(message)
  }
  const backgroundChange = (fn: (w: Workflow) => Workflow, message?: string) => {
    void change(fn, message).catch((e) => ws.setError(e.message))
  }
  function newEdge(source: string, target: string): Edge {
    return { id: crypto.randomUUID(), source, target, condition: 'success' }
  }
  const selectedNode =
    dialog && 'id' in dialog ? workflow?.subagents.find((t) => t.id === dialog.id) : undefined
  const selectedEdge =
    dialog && 'id' in dialog ? workflow?.edges.find((e) => e.id === dialog.id) : undefined
  const selectedRun =
    dialog?.kind === 'run-detail' ? ws.runs.find((r) => r.id === dialog.id) : undefined
  const workflowRuns = ws.runs.filter((r) => r.workflowId === workflow?.id)
  function openNode(id = '') {
    setDialog({ kind: 'node', id })
    void ws.refreshAgents().catch((error) => ws.setError(error.message))
  }
  const permissionRun = ws.runs.find(run => run.fileAccess)
  const permissionNode = permissionRun?.subagents.find(node => node.subagentId === permissionRun.fileAccess?.requestId)
  const errorBanner = ws.error && (
            <div role="alert" className="global-error">
              <CircleX size={17} />
              <span>{ws.error}</span>
              {loading && <button onClick={() => void ws.reload()}>{t('重新连接', 'Reconnect')}</button>}
              <button className="icon-btn" aria-label={t('关闭提示', 'Dismiss notification')} onClick={() => ws.setError('')}>
                <X size={15} />
              </button>
            </div>
          )
  const statusToast = toast && (
        <div key={toast.id} className="toast" role="status">
          <Check size={15} />
          {toast.message}
        </div>
      )
  const brandButton = <button type="button" className="user-profile-trigger" aria-label={t('我的设置', 'My settings')} aria-haspopup="dialog" onClick={() => go('profile')}><UserAvatar /></button>
  return (
    <div className="app-shell">
      {permissionRun?.fileAccess && <FileAccessDialog key={permissionRun.fileAccess.id} chat={permissionRun.id}
        specialist={permissionNode ? workflowSubagentAlias(permissionNode) : 'subagent'}
        question={permissionRun.fileAccess} />}
      <WorkspaceRail providerMissing={!!ws.agents?.providerReminder} arrivingProjects={arrivingProjects}
        onProjectArrived={key => setArrivingProjects(current => current.filter(item => item !== key))}
        detail={agentDetail} setDetail={setAgentDetail} summaries={summaries} brand={brandButton} history={workspaceHistory}
        onChange={path => changeWorkspaceHistory(state => selectWorkspace(state, path), { select: true })}
        onRename={renameWorkspace}
        onMove={(source, target) => changeWorkspaceHistory(state => moveWorkspace(state, source, target))}
        onRemove={path => changeWorkspaceHistory(state => removeWorkspace(state, path), { message: t('已移入回收箱', 'Moved to Trash') })}
        onRestore={path => changeWorkspaceHistory(state => restoreWorkspace(state, path), { message: t('Agent 已恢复', 'Agent restored') })}
        onDelete={purgeTrash} />
      <div className="main-column">
        <main className="manager-main" aria-label={t('对话', 'Chats')}>
          {route === 'manager' && errorBanner}
            {ws.agents && <ManagerPage providerReminder={ws.agents.providerReminder} onAgentDetail={setAgentDetail}
              summaries={summaries} setSummaries={setSummaries}
              runs={ws.runs}
              workflows={ws.workflows}
              history={workspaceHistory}
              onRefresh={ws.workflowsChanged}
              watchRun={ws.watchRun}
              onAnswer={ws.answerRun}
              onOpenWorkflow={(id) => go('w/' + id)}
            />}
        </main>
      </div>
      {route !== 'manager' && <Modal title={t('设置', 'Settings')} className="settings-center" onClose={() => go('manager')}>
        <div className="settings-center-layout">
          <nav aria-label={t('设置分类', 'Settings categories')} className="settings-sections">
            {nav.filter(item => item.path !== 'manager').map(item => <button key={item.path}
              aria-current={active === item.path ? 'page' : undefined}
              onClick={() => go(item.path === 'workflows' ? workflowRoute : item.path)}>
              <item.icon size={17} /><span>{item.title}</span>
            </button>)}
          </nav>
          <section className="settings-center-content" aria-label={nav.find(item => item.path === active)?.title}>
          {editor && (
            <header className="editor-toolbar">
              <button className="text-button" onClick={() => go('workflows')}>
                <ArrowLeft size={15} /> {t('返回工作流列表', 'Back to workflows')}
              </button>
              <button className="btn compact" onClick={() => setDialog({ kind: 'create' })}>
                <Plus size={15} /> {t('新建工作流', 'New workflow')}
              </button>
            </header>
          )}
          {errorBanner}
          {loading ? (
            <div className="loading">
              <FlowIcon size={26} />
              <p>{t('正在连接本地工作空间…', 'Connecting to the local workspace…')}</p>
            </div>
          ) : editor && workflow ? (
            <>
              <section className="workflow-heading">
                <div>
                  <h1>{workflow.name}</h1>
                  {workflow.description && <p>{workflow.description}</p>}
                </div>
                <div className="workflow-actions">
                  <button
                    className="btn primary"
                    disabled={!workflow.subagents.length || ws.saving > 0}
                    onClick={() => setDialog({ kind: 'run' })}
                  >
                    <Play size={14} fill="currentColor" />
                    {t('运行工作流', 'Run workflow')}
                  </button>
                  <button className="btn" onClick={() => setDialog({ kind: 'edit' })}>
                    <SlidersHorizontal size={15} />
                    {t('编辑信息', 'Edit details')}
                  </button>
                </div>
              </section>
              <div className="tabs" role="group" aria-label={t('工作流视图', 'Workflow view')}>
                <button
                  aria-pressed={tab === 'canvas'}
                  onClick={() => setTab('canvas')}
                  className={tab === 'canvas' ? 'active' : ''}
                >
                  <FlowIcon size={16} />
                  {t('流程编排', 'Workflow editor')}
                </button>
                <button
                  aria-pressed={tab === 'history'}
                  onClick={() => setTab('history')}
                  className={tab === 'history' ? 'active' : ''}
                >
                  <History size={16} />
                  {t('运行记录', 'Run history')} <span className="count">{workflowRuns.length}</span>
                </button>
                <span className="saved">
                  <CheckCheck size={15} />
                  {ws.saving ? t('正在保存…', 'Saving…') : t('已保存到本机', 'Saved locally')}
                </span>
              </div>
              {tab === 'canvas' ? (
                <>
                  {expanded && (
                    <div className="expand-backdrop" onClick={() => setExpanded(false)} />
                  )}
                  <section className={'surface graph-panel' + (expanded ? ' expanded' : '')}>
                    <div className="panel-heading">
                      <div className="section-title">
                        <span className="heading-glyph">
                          <GitBranch size={17} />
                        </span>
                        <h2>{t('流程画布', 'Workflow canvas')}</h2>
                        <span className="metadata">
                          {workflow.subagents.length}{t(' 个 subagent', ' subagents')}<span>·</span>
                          {workflow.edges.length} {t('条连线', 'connections')}
                        </span>
                      </div>
                      <div className="canvas-tools">
                        <button className="icon-btn" title={t('操作指南', 'Canvas guide')} aria-label={t('操作指南', 'Canvas guide')} onClick={() => setDialog({ kind: 'help' })}>
                          <CircleHelp size={15} />
                        </button>
                        <div className="segmented">
                          <button
                            className={mode === 'select' ? 'selected' : ''}
                            aria-label={t('选择 subagent', 'Select subagents')}
                            title={t('选择 subagent', 'Select subagents')}
                            aria-pressed={mode === 'select'}
                            onClick={() => setMode('select')}
                          >
                            <MousePointer2 size={15} />
                          </button>
                          <button
                            className={mode === 'pan' ? 'selected' : ''}
                            aria-label={t('平移画布', 'Pan canvas')}
                            title={t('平移画布', 'Pan canvas')}
                            aria-pressed={mode === 'pan'}
                            onClick={() => setMode('pan')}
                          >
                            <Hand size={15} />
                          </button>
                        </div>
                        <button className="btn compact add-btn" onClick={() => openNode()}>
                          <Plus size={15} />
                          {t('添加 subagent', 'Add subagent')}
                        </button>
                        <button
                          className="icon-btn expand-btn"
                          onClick={() => setExpanded(!expanded)}
                          title={expanded ? t('收起画布', 'Collapse canvas') : t('展开画布', 'Expand canvas')}
                          aria-label={expanded ? t('收起画布', 'Collapse canvas') : t('展开画布', 'Expand canvas')}
                        >
                          {expanded ? <Minimize2 size={15} /> : <Maximize2 size={15} />}
                        </button>
                      </div>
                    </div>
                    <div className="graph-size">
                      <Canvas
                        key={workflow.id}
                        workflow={workflow}
                        selectedId={dialog && 'id' in dialog ? dialog.id : null}
                        mode={mode}
                        viewport={canvasViewport}
                        onViewportChange={setCanvasViewport}
                        onSelectNode={openNode}
                        onSelectEdge={(id) => setDialog({ kind: 'edge', id })}
                        onAddNode={() => openNode()}
                        onMove={(id, position) =>
                          backgroundChange((w) => ({
                            ...w,
                            subagents: w.subagents.map((t) => (t.id === id ? { ...t, position } : t)),
                          }))
                        }
                        onConnect={(source, target) =>
                          backgroundChange(
                            (w) => ({ ...w, edges: [...w.edges, newEdge(source, target)] }),
                            t('已连接 subagent', 'Subagents connected'),
                          )
                        }
                      />
                    </div>
                  </section>
                </>
              ) : (
                <RunList
                  runs={workflowRuns}
                  onSelect={(id) => setDialog({ kind: 'run-detail', id })}
                />
              )}
            </>
          ) : page === 'workflows' ? (
            <>
              {missingWorkflow && <p className="global-error" role="status">{t('该工作流已删除或不存在。', 'This workflow was deleted or does not exist.')}</p>}
              <Library
                workflows={ws.workflows}
                runs={ws.runs}
                tab={route === 'runs' ? 'runs' : 'flows'}
                onTab={(next) => go(next === 'runs' ? 'runs' : 'workflows')}
                search={librarySearch}
                onSearch={setLibrarySearch}
                open={(id) => go('w/' + id)}
                openRun={(id) => setDialog({ kind: 'run-detail', id })}
                create={() => setDialog({ kind: 'create' })}
                onDelete={askDelete}
              />
            </>
          ) : null}
          <SidebarTab active={page === 'memory' && !loading}>
            <MemoryPage />
          </SidebarTab>
          <SidebarTab active={page === 'skills' && !loading}>
            <SkillsPage />
          </SidebarTab>
          {page === 'capabilities' && <CapabilitiesPage />}
          <SidebarTab active={page === 'profile'}>
            <UserProfile />
          </SidebarTab>
          <SidebarTab active={page === 'manager-settings' && !loading}>
            <ManagerSettingsPage workspace={workspaceHistory.current} key={route} initialSection={route === 'settings/permissions' ? 'permissions' : 'mcp'} />
          </SidebarTab>
          <SidebarTab active={page === 'providers' && !loading}>
            {ws.agents && <AgentsPage
              updateDiscovery={ws.setAgents}
              discovery={ws.agents}
              refresh={ws.refreshAgents}
              saveModels={async (id, models, imageInputOverrides) => {
                ws.setAgents(await api<Discovery>('/providers/' + encodeURIComponent(id) + '/enabled-models', 'PUT', { models, imageInputOverrides }))
                notify(t('模型设置已更新', 'Model settings updated'))
              }}
              saveProvider={async (id, data) => {
                const path = id ? '/providers/' + encodeURIComponent(id) : '/providers'
                ws.setAgents(await api<Discovery>(path, id ? 'PUT' : 'POST', data))
                notify(id ? t('供应商已更新', 'Provider updated') : t('供应商已添加', 'Provider added'))
              }}
              removeProvider={async id => {
                ws.setAgents(await api<Discovery>('/providers/' + encodeURIComponent(id), 'DELETE'))
                notify(t('供应商已删除', 'Provider deleted'))
              }}
              setDefault={async (sourceId) => {
                ws.setAgents(await api<Discovery>('/agents/pi/default', 'POST', { sourceId }))
                notify(t('默认配置已更新', 'Defaults updated'))
              }}
              configure={async (sourceId) => {
                ws.setAgents(await api<Discovery>('/agents/pi', 'POST', { sourceId }))
                notify(t('供应商配置已导入', 'Provider settings imported'))
              }}
            />}
          </SidebarTab>
          </section>
        </div>
        {statusToast}
      </Modal>}
      {route === 'manager' && statusToast}
      {(dialog?.kind === 'create' || (dialog?.kind === 'edit' && workflow)) && (
        <WorkflowForm
          workspacePath={projectPath}
          workflow={dialog.kind === 'edit' ? workflow : undefined}
          onClose={close}
          onDelete={() => { if (workflow) askDelete(workflow) }}
          onSave={async (name, description, projectPath) => {
            if (dialog.kind === 'edit') {
              await change((w) => ({ ...w, name, description }), t('工作流已更新', 'Workflow updated'))
              close()
            } else {
              const created = await ws.create({
                id: crypto.randomUUID(),
                name,
                description,
                subagents: [],
                edges: [],
                updatedAt: new Date().toISOString(),
              }, projectPath)
              go('w/' + created.id)
              notify(t('工作流已创建', 'Workflow created'))
            }
          }}
        />
      )}
      {dialog?.kind === 'node' && workflow && (
        <NodeForm
          key={workflow.id + '/' + dialog.id}
          node={selectedNode}
          workflow={workflow}
          agents={ws.agents}
          onClose={close}
          onDelete={() => setDialog({ kind: 'delete-node', id: dialog.id })}
          onSave={async (node, upstream) => {
            await change(
              (w) => ({
                ...w,
                subagents: selectedNode
                  ? w.subagents.map((t) => (t.id === node.id ? { ...node, position: t.position } : t))
                  : [...w.subagents, node],
                edges: upstream ? [...w.edges, newEdge(upstream, node.id)] : w.edges,
              }),
              selectedNode ? t('subagent 已更新', 'Subagent updated') : t('subagent 已创建', 'Subagent created'),
            )
            close()
          }}
        />
      )}
      {dialog?.kind === 'edge' && selectedEdge && workflow && (
        <EdgeForm
          edge={selectedEdge}
          workflow={workflow}
          onClose={close}
          onDelete={() => setDialog({ kind: 'delete-edge', id: selectedEdge.id })}
          onSave={async (edge) => {
            await change(
              (w) => ({ ...w, edges: w.edges.map((e) => (e.id === edge.id ? edge : e)) }),
              t('分支已更新', 'Branch updated'),
            )
            close()
          }}
        />
      )}
      {dialog?.kind === 'run' && workflow && (
        <RunForm
          workspacePaths={workspaceHistory.paths}
          workflow={workflow}
          agents={ws.agents}
          onClose={close}
          onConfigure={() => go('providers')}
          onStart={async (input, workspacePath, sourceId) => {
            if (sourceId) ws.setAgents(await api<Discovery>('/agents/pi', 'POST', { sourceId }))
            const run = await api<Run>('/workflows/' + workflow.id + '/runs', 'POST', { input, workspacePath })
            await ws.refreshRuns()
            setTab('history')
            setDialog({ kind: 'run-detail', id: run.id })
          }}
        />
      )}
      {selectedRun && (
        <RunDetails
          run={selectedRun}
          answer={ws.answerRun}
          onClose={close}
          cancel={async () => {
            await api('/runs/' + selectedRun.id + '/cancel', 'POST', {})
            await ws.refreshRuns()
          }}
        />
      )}
      {dialog?.kind === 'delete-workflow' && (
        <Modal title={t(`删除工作流『${dialog.target.name}』？`, `Delete workflow “${dialog.target.name}”?`)} onClose={() => { if (!deleting.current) close() }}>
          <Form
            onClose={close}
            submit={t('确认删除', 'Confirm deletion')}
            onSubmit={async () => {
              if (deleting.current) return
              deleting.current = true
              try {
                const message = await ws.remove(dialog.target.id)
                if (getRoute() === route) go('workflows')
                notify(message)
              } finally {
                deleting.current = false
              }
            }}
          >
            <p>{t('工作流及其 subagent 和连线将永久删除。运行记录和工作区文件会保留。', 'This permanently deletes the workflow, its subagents, and its connections. Run history and workspace files will be kept.')}</p>
          </Form>
        </Modal>
      )}
      {(dialog?.kind === 'delete-node' || dialog?.kind === 'delete-edge') && workflow && (
        <Modal title={t('确认删除', 'Confirm deletion')} onClose={close}>
          <Form
            onClose={close}
            submit={t('确认删除', 'Confirm deletion')}
            onSubmit={async () => {
              if (dialog.kind === 'delete-node')
                await change((w) => ({
                  ...w,
                  subagents: w.subagents.filter((t) => t.id !== dialog.id),
                  edges: w.edges.filter((e) => e.source !== dialog.id && e.target !== dialog.id),
                }))
              if (dialog.kind === 'delete-edge')
                await change((w) => ({ ...w, edges: w.edges.filter((e) => e.id !== dialog.id) }))
              close()
              notify(t('已删除', 'Deleted'))
            }}
          >
            <p>
              {dialog.kind === 'delete-node'
                ? t('删除「', 'Delete “') + (selectedNode ? workflowSubagentAlias(selectedNode) : t('subagent', 'subagent')) + t('」及与它相连的分支？', '” and its connected branches?')
                : t('删除这条连线？', 'Delete this connection?')}
            </p>
          </Form>
        </Modal>
      )}
      {dialog?.kind === 'help' && (
        <Modal title={t('画布操作指南', 'Canvas guide')} onClose={close}>
          <div className="help-body">
            <p>
              <MousePointer2 size={17} />
              <span>
                <b>{t('编辑 subagent', 'Edit subagents')}</b>{t('点击 subagent 可修改指令、模型和思考强度。拖动 subagent 可调整位置。', 'Click a subagent to edit its instructions, model, and reasoning level. Drag it to reposition it.')}
              </span>
            </p>
            <p>
              <GitBranch size={17} />
              <span>
                <b>{t('连接与分支', 'Connections and branches')}</b>{t('从一个 subagent 的输出点拖到另一个的输入点。点击连线设置主 Agent 分派任务的条件。', 'Drag from one subagent’s output to another’s input. Click the connection to choose when the lead agent assigns the next task.')}
              </span>
            </p>
            <p>
              <Hand size={17} />
              <span>
                <b>{t('浏览画布', 'Navigate the canvas')}</b>{t('切换手形工具拖动画布，使用左下角控件缩放或适应视图。', 'Use the hand tool to pan. Use the controls at the bottom left to zoom or fit the canvas.')}
              </span>
            </p>
          </div>
        </Modal>
      )}
    </div>
  )
}
