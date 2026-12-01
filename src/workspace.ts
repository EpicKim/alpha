import { t } from './locale'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { Discovery, Run, Workflow } from '../shared/types'

export function isActiveRun(run: Run) {
  return run.status === 'queued' || run.status === 'running' || run.status === 'waiting'
}

export class ApiError extends Error {
  constructor(readonly status: number, message: string) { super(message) }
}

export async function api<T>(path: string, method = 'GET', payload?: unknown): Promise<T> {
  const response = await fetch('/api' + path, {
    method,
    headers: payload === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: payload === undefined ? undefined : JSON.stringify(payload),
  })
  if (!response.ok) {
    const problem = await response.json().catch(() => ({}))
    throw new ApiError(response.status, problem.error || t('请求失败，请重试。', 'Request failed. Try again.'))
  }
  if (response.status === 204) return undefined as T
  return response.json()
}

export function useWorkspace(workspacePath: string | undefined, route: string) {
  const listPath = workspacePath === undefined ? '/workflows' : '/workflows?workspacePath=' + encodeURIComponent(workspacePath)
  const [catalog, setCatalog] = useState<{ path: string; items: Workflow[] }>()
  const workflowsReady = catalog?.path === listPath
  const workflows = workflowsReady ? catalog.items : []
  const current = useRef(workflows)
  const queue = useRef<Promise<unknown>>(Promise.resolve())
  const channel = useRef<BroadcastChannel | null>(null)
  const [agents, setAgents] = useState<Discovery | null>(null)
  const [savedRuns, setRuns] = useState<Run[]>([])
  const [liveRuns, setLiveRuns] = useState<ReadonlyMap<string, Run>>(() => new Map())
  const runs = useMemo(() => savedRuns.map(run => isActiveRun(run) ? liveRuns.get(run.id) ?? run : run), [savedRuns, liveRuns])
  const [ready, setReady] = useState(false)
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(0)
  // Serialize definition reads and writes so an earlier refresh cannot restore a deleted item.
  const enqueue = useCallback(<T,>(operation: () => Promise<T>) => {
    const job = queue.current.then(operation)
    queue.current = job.catch(() => {})
    return job
  }, [])
  const replace = useCallback((items: Workflow[]) => {
    current.current = items
    setCatalog({ path: listPath, items })
  }, [listPath])
  const refreshWorkflows = useCallback(() => enqueue(async () => {
    replace(await api<Workflow[]>(listPath))
  }), [enqueue, replace, listPath])
  useEffect(() => {
    if (typeof BroadcastChannel === 'undefined') return
    const updates = new BroadcastChannel('alpha.workflow-deletions')
    channel.current = updates
    updates.onmessage = () => { void refreshWorkflows().catch(err => setError(err.message)) }
    return () => {
      channel.current = null
      updates.close()
    }
  }, [refreshWorkflows])
  useEffect(() => {
    const focused = () => { void refreshWorkflows().catch(err => setError(err.message)) }
    window.addEventListener('focus', focused)
    return () => window.removeEventListener('focus', focused)
  }, [refreshWorkflows])
  const refreshAgents = useCallback(async () => setAgents(await api<Discovery>('/agents')), [])
  const runRead = useRef(0)
  const refreshRuns = useCallback(async () => {
    const revision = ++runRead.current
    const latest = await api<Run[]>('/runs')
    if (revision !== runRead.current) return
    setRuns(previous => {
      const finished = new Map(previous.filter(run => !isActiveRun(run) && run.status !== 'paused').map(run => [run.id, run]))
      return latest.map(run => isActiveRun(run) ? finished.get(run.id) ?? run : run)
    })
  }, [])
  const watchRun = useCallback((id: string) => {
    if (typeof EventSource === 'undefined') return
    const source = new EventSource('/api/runs/' + encodeURIComponent(id) + '/events')
    let last: Run | undefined
    function release() {
      if (!last) return
      const snapshot = last
      last = undefined
      setRuns(previous => previous.map(run => run.id === id && isActiveRun(run) ? snapshot : run))
      setLiveRuns(previous => {
        const next = new Map(previous)
        next.delete(id)
        return next
      })
    }
    source.onmessage = event => {
      if (source.readyState === EventSource.CLOSED) return
      const run: Run = JSON.parse(event.data)
      if (run.id !== id) return
      last = run
      if (isActiveRun(run)) {
        setLiveRuns(previous => new Map(previous).set(id, run))
      } else {
        source.close()
        release()
      }
    }
    source.onerror = release
    return () => {
      source.close()
      release()
    }
  }, [])
  const answerRun = useCallback(async (runId: string, questionId: string, answer: string) => {
    const updated = await api<Run>('/runs/' + runId + '/answer', 'POST', { questionId, answer })
    setRuns(items => items.map(run => run.id === runId && isActiveRun(run) ? updated : run))
  }, [])
  const refreshWork = useCallback(async () => {
    await Promise.all([refreshWorkflows(), refreshRuns()])
  }, [refreshWorkflows, refreshRuns])
  const reload = useCallback(async () => {
    setError('')
    try {
      await Promise.all([refreshWork(), refreshAgents()])
      setReady(true)
    } catch (err) {
      setError((err as Error).message)
    }
  }, [refreshWork, refreshAgents])
  useEffect(() => {
    void Promise.all([refreshAgents(), refreshRuns()]).then(() => setReady(true)).catch(err => setError(err.message))
  }, [refreshAgents, refreshRuns])
  useEffect(() => {
    void refreshWorkflows().catch(err => setError(err.message))
  }, [refreshWorkflows, route])
  const workflowsChanged = useCallback(async () => {
    channel.current?.postMessage('workflows')
    await refreshWork()
  }, [refreshWork])
  const needsPolling = savedRuns.some(run => isActiveRun(run) && !liveRuns.has(run.id))
  useEffect(() => {
    if (!needsPolling) return
    let active = true
    let timer: ReturnType<typeof setTimeout>
    async function poll() {
      try {
        await refreshRuns()
      } catch (err) {
        if (active) setError((err as Error).message)
      }
      if (active) timer = setTimeout(poll, 1000)
    }
    timer = setTimeout(poll, 750)
    return () => { active = false; clearTimeout(timer) }
  }, [needsPolling, refreshRuns])
  async function change(id: string, mutate: (previous: Workflow) => Workflow) {
    setSaving((n) => n + 1)
    try {
      await enqueue(async () => {
        const previous = current.current.find((item) => item.id === id)
        if (!previous) throw new Error(t('工作流已删除。', 'Workflow deleted.'))
        try {
          const next = await api<Workflow>('/workflows/' + id, 'PUT', mutate(previous))
          replace(current.current.map((item) => (item.id === id ? next : item)))
          channel.current?.postMessage(id)
        } catch (err) {
          replace(await api<Workflow[]>(listPath))
          throw err
        }
      })
    } finally {
      setSaving((n) => n - 1)
    }
  }
  function create(item: Workflow, projectPath?: string) {
    return enqueue(async () => {
      const saved = await api<Workflow>('/workflows', 'POST', { ...item, projectPath })
      replace([...current.current, saved])
      channel.current?.postMessage(saved.id)
      return saved
    })
  }
  function remove(id: string) {
    return enqueue(async () => {
      try {
        await api('/workflows/' + id, 'DELETE')
      } catch (err) {
        if (!(err instanceof ApiError && err.status === 404)) throw err
        replace(current.current.filter(item => item.id !== id))
        try {
          replace(await api<Workflow[]>(listPath))
        } catch (refreshError) {
          setError(t('刷新工作流列表失败：', 'Could not refresh the workflow list: ') + (refreshError as Error).message)
        }
        return t('该工作流已被删除', 'This workflow has already been deleted')
      }
      replace(current.current.filter(item => item.id !== id))
      channel.current?.postMessage(id)
      return t('工作流已删除', 'Workflow deleted')
    })
  }
  return {
    workflows,
    workflowsReady,
    agents,
    runs,
    ready,
    error,
    saving,
    reload,
    workflowsChanged,
    setError,
    setAgents,
    refreshAgents,
    refreshRuns,
    watchRun,
    answerRun,
    change,
    create,
    remove,
  }
}
