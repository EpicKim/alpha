import { lstatSync, realpathSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, relative, sep } from 'node:path'
import { HttpError } from './http'
import type { Store } from './store'
import { activeTerminalDirectories } from './terminal-jobs'

function contains(parent: string, child: string) {
  const path = relative(parent, child)
  return !isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep)
}

export function purgeWorkspaceTrash(store: Store, { paths, deleteDirectories }: Record<string, unknown>) {
  if (!Array.isArray(paths) || !paths.length || !paths.every(p => typeof p === 'string') || typeof deleteDirectories !== 'boolean')
    throw new HttpError(400, '删除请求无效。')
  return store.transaction(() => {
    const { revision, history } = store.workspaceHistory
    const trash = history?.trashedPaths ?? []
    if (!history || paths.some(path => !trash.includes(path))) throw new HttpError(409, '回收箱已变化，请重新确认。')
    const targets = new Set<string>(paths)
    const remaining = trash.filter(path => !targets.has(path))
    if (deleteDirectories) {
      const data = realpathSync.native(store.directory)
      const protectedPaths = [realpathSync.native(homedir()), realpathSync.native(process.cwd()), data, ...history.paths, ...remaining, ...activeTerminalDirectories()]
      for (const path of targets) {
        const info = lstatSync(path, { throwIfNoEntry: false })
        if (!isAbsolute(path) || dirname(path) === path || contains(data, path) || protectedPaths.some(p => contains(path, p)) ||
          (info && (!info.isDirectory() || realpathSync.native(path) !== path))) throw new HttpError(409, `无法安全删除此目录：${path}`)
      }
    }
    const snapshot = store.saveWorkspaceHistory(revision, { ...history, trashedPaths: remaining })
    if (deleteDirectories) for (const path of targets) rmSync(path, { recursive: true, force: true })
    return snapshot
  })
}
