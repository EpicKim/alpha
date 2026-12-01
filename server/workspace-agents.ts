import { randomUUID } from 'node:crypto'
import { lstat, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { HttpError } from './http'
import { resolveWorkspacePath } from './paths'

export async function workspaceAgents(body: Record<string, unknown>, save: boolean) {
  const directory = resolveWorkspacePath(body.workspacePath)
  if (!directory) throw new HttpError(400, '请选择工作区。')
  const path = join(directory, 'AGENTS.md')
  try {
    const info = await lstat(path).catch(error => {
      if (error.code !== 'ENOENT') throw error
      return null
    })
    if (info && !info.isFile()) throw new HttpError(400, 'AGENTS.md 必须是工作区根目录的普通文件。')
    if (save) {
      if (typeof body.content !== 'string') throw new HttpError(400, '文件内容须为文本。')
      const temp = join(directory, `.AGENTS-${randomUUID()}.tmp`)
      try {
        await writeFile(temp, body.content, { flag: 'wx', mode: info?.mode ?? 0o600 })
        await rename(temp, path)
      } finally { await rm(temp, { force: true }).catch(() => {}) }
      return { path }
    }
    if (!info) {
      await writeFile(path, '', { flag: 'wx' }).catch(error => {
        if (error.code !== 'EEXIST') throw error
      })
      if (!(await lstat(path)).isFile()) throw new HttpError(400, 'AGENTS.md 必须是普通文件。')
    }
    return { path, content: new TextDecoder('utf-8', { fatal: true }).decode(await readFile(path)) }
  } catch (error) {
    if (error instanceof HttpError) throw error
    throw new HttpError(400, `无法${save ? '保存' : '读取'} AGENTS.md（${(error as NodeJS.ErrnoException).code ?? '文件错误'}）。`)
  }
}
