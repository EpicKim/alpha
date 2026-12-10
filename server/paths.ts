import { realpathSync, statSync } from 'node:fs'
import { readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path'
import type { WorkspaceDirectory, WorkspaceEntry } from '../shared/workspace'
import { HttpError } from './http'

export function alphaDirectory(parent: string): string {
  return join(parent, '.alpha')
}

export function databasePath(directory: string): string {
  return join(directory, 'chats.sqlite')
}

export function dataDirectory(): string {
  const configured = process.env.ALPHA_DATA_DIR
  return configured ? resolve(configured) : alphaDirectory(homedir())
}

export function resolveWorkspacePath(value: unknown): string | undefined {
  if (value === undefined || value === '') return undefined
  if (typeof value !== 'string' || !isAbsolute(value) ||
      (process.platform === 'win32' && parse(value).root.length < 3)) {
    throw new HttpError(400, '请输入工作区文件夹的完整路径。')
  }
  try {
    const path = realpathSync.native(value)
    if (statSync(path).isDirectory()) return path
  } catch {
    // Missing and inaccessible directories both require a new selection.
  }
  throw new HttpError(400, '工作区文件夹不存在或无法访问。')
}

export async function browseWorkspace(value: unknown): Promise<WorkspaceDirectory> {
  const path = resolveWorkspacePath(value) ?? homedir()
  const entries = await readdir(path, { withFileTypes: true }).catch(() => {
    throw new HttpError(400, '无法读取此文件夹。')
  })
  const folders = entries.filter(entry => entry.isDirectory()).map(entry => entry.name)
  for (const entry of entries.filter(entry => entry.isSymbolicLink())) {
    const target = await stat(join(path, entry.name)).catch(() => null)
    if (target?.isDirectory()) folders.push(entry.name)
  }
  const ranked = await Promise.all(folders.map(async name => {
    const folderPath = join(path, name)
    if (name.startsWith('.')) return { name, path: folderPath, rank: 2 }
    const marker = await stat(join(folderPath, 'AGENTS.md')).catch(() => null)
    return { name, path: folderPath, rank: marker?.isFile() ? 0 : 1 }
  }))
  ranked.sort((a, b) => a.rank - b.rank || fileNames.compare(a.name, b.name))
  const parent = dirname(path)
  return {
    path,
    parent: parent === path ? null : parent,
    folders: ranked.map(({ name, path }) => ({ name, path })),

  }
}

const fileNames = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' })

export async function listWorkspaceEntries(value: unknown, folder: unknown = ''): Promise<WorkspaceEntry[]> {
  const root = resolveWorkspacePath(value)
  if (!root || typeof folder !== 'string' || isAbsolute(folder)) throw new HttpError(400, '请选择项目目录。')
  const path = resolveWorkspacePath(resolve(root, folder))!
  const fromRoot = relative(root, path)
  if (isAbsolute(fromRoot) || fromRoot === '..' || fromRoot.startsWith('..' + sep)) throw new HttpError(400, '目录超出当前项目。')
  const entries = await readdir(path, { withFileTypes: true }).catch(() => {
    throw new HttpError(400, '无法读取此文件夹。')
  })
  return entries.filter(entry => entry.name !== '.git' && entry.name !== '.DS_Store')
    .map<WorkspaceEntry>(entry => ({ name: entry.name, kind: entry.isDirectory() ? 'folder' : entry.isSymbolicLink() ? 'link' : 'file' }))
    .sort((a, b) => Number(b.kind === 'folder') - Number(a.kind === 'folder') || fileNames.compare(a.name, b.name))
}
