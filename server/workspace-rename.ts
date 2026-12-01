import { lstatSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { HttpError } from './http'
import { projectDirectoryName } from './project-initialization'
import type { Store } from './store'
import { activeTerminalDirectories } from './terminal-jobs'
import { moveEntry } from './workspace-entries'

function contains(parent: string, path: string) {
  const rel = relative(parent, path)
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)
}

export function renameWorkspace(store: Store, body: Record<string, unknown>) {
  const source = body.workspacePath, name = projectDirectoryName(body.name)
  if (typeof source !== 'string' || !isAbsolute(source)) throw new HttpError(400, '请选择工作区。')
  const target = join(dirname(source), name)
  let moved = false
  try {
    return store.transaction(() => {
      const previous = store.workspaceHistory
      if (!previous.history?.paths.includes(source)) throw new HttpError(404, '工作区不在 Agent 列表中。')
      const info = lstatSync(source, { throwIfNoEntry: false })
      if (!info) throw new HttpError(404, '工作区目录不存在。')
      if (!info.isDirectory() || realpathSync.native(source) !== source || dirname(source) === source ||
          contains(source, realpathSync.native(homedir())) || contains(source, process.cwd()) ||
          contains(source, realpathSync.native(store.directory)) || contains(realpathSync.native(store.directory), source)) {
        throw new HttpError(400, '无法重命名此目录。')
      }
      if (source === target) return { ...previous, history: previous.history, workspacePath: source }
      if (activeTerminalDirectories().some(path => contains(source, path))) throw new HttpError(409, '请先停止工作区内的终端任务。')
      const snapshot = store.renameWorkspace(source, target)
      moveEntry(source, target)
      moved = true
      return { ...snapshot, workspacePath: target }
    })
  } catch (error) {
    if (moved) {
      try { moveEntry(target, source) } catch { throw new HttpError(500, `状态保存失败，目录未能移回，请检查 ${target}。`) }
    }
    if (error instanceof HttpError) throw error
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'EEXIST' || code === 'ENOTEMPTY') throw new HttpError(409, '已存在同名文件或文件夹。')
    if (code === 'ENOENT') throw new HttpError(404, '工作区目录不存在。')
    if (code === 'EACCES' || code === 'EPERM' || code === 'EBUSY') throw new HttpError(409, '目录正在使用或无权重命名。')
    throw error
  }
}
