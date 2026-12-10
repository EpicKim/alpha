import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import type { Workflow } from '../shared/types'
import { HttpError } from './http'
import { alphaDirectory, databasePath } from './paths'
import { parseWorkflow } from './workflow'
import { checkedDirectory, readWorkflows, type WorkflowFiles } from './workflow-files'

// Read initialized Git links only. Do not recurse into arbitrary project directories.
export function submoduleDirectories(workspace: string): string[] {
  if (!existsSync(join(workspace, '.git')) || !existsSync(join(workspace, '.gitmodules'))) return []
  const entries = execFileSync('git', ['ls-files', '--stage', '-z'], {
    cwd: workspace, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
  }).split('\0')
  const directories: string[] = []
  for (const entry of entries) {
    const link = /^160000 [0-9a-f]+ 0\t([\s\S]+)$/.exec(entry)
    if (!link) continue
    const directory = join(workspace, link[1])
    if (!existsSync(join(directory, '.git')) || realpathSync.native(directory) !== directory) continue
    directories.push(directory, ...submoduleDirectories(directory))
  }
  return directories
}

// Project workflow files travel with the checkout.
export function projectWorkflowDirectory(workspace: string, create = false, staged?: WorkflowFiles): string | undefined {
  if (!existsSync(workspace)) return undefined
  if (realpathSync.native(workspace) !== workspace) throw new HttpError(409, '项目目录已变更。')
  const directory = alphaDirectory(workspace)
  if (create) mkdirSync(directory, { recursive: true, mode: 0o700 })
  if (!existsSync(directory)) return undefined
  if (!lstatSync(directory).isDirectory()) throw new HttpError(409, '项目配置目录无效。')
  // A workspace can contain the application's global data directory (typically ~).
  const isolated = join(directory, 'project-workflows')
  const target = existsSync(databasePath(directory)) || checkedDirectory(isolated)
    ? isolated : join(directory, 'workflows')
  return create || staged?.hasChanges(target) || checkedDirectory(target) ? target : undefined
}

export function readProject(workspace: string, id?: string, files?: WorkflowFiles): Workflow[] {
  const file = projectWorkflowDirectory(workspace, false, files)
  if (!file) return []
  return (files ? files.read(file) : readWorkflows(file))
    .filter(item => !id || item.id === id)
    .map(item => {
      const workflow = { ...item, workspacePath: workspace }
      parseWorkflow(workflow)
      return workflow
    })
}
