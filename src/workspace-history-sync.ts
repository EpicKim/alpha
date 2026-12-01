import { t } from './locale'
import { ApiError, api } from './workspace'
import { withWorkspacePaths, type WorkspaceHistory } from './manager-workspaces'

type Snapshot = { revision: number; history: WorkspaceHistory | null }
type Update = (history: WorkspaceHistory) => WorkspaceHistory
const endpoint = '/workspaces/history'

export async function syncWorkspaceHistory(current?: string, update?: Update, select = false) {
  for (let attempt = 0; attempt < 8; attempt++) {
    const { revision, history } = await api<Snapshot>(endpoint)
    const base = history ?? { current: '', paths: [] }
    const view = withWorkspacePaths({ ...base, current: current ?? base.current }, base.paths)
    if (!update) return { next: view, sharedPaths: base.paths }
    const next = update(view)
    // Reading or rearranging the list keeps the last explicitly selected default.
    const saved = select ? next : withWorkspacePaths({ ...next, current: base.current }, next.paths)
    if (JSON.stringify(saved) !== JSON.stringify(base)) {
      try {
        await api<Snapshot>(endpoint, 'POST', { revision, history: saved })
      } catch (error) {
        if (error instanceof ApiError && error.status === 409) continue
        throw error
      }
    }
    return { next, sharedPaths: base.paths }
  }
  throw new Error(t('工作区列表更新冲突，请重试。', 'Workspace list update conflict. Try again.'))
}
