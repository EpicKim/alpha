import { execFile } from 'node:child_process'
import { lstatSync, mkdirSync, realpathSync, rmSync, rmdirSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, relative, sep, toNamespacedPath } from 'node:path'
import { getSystemErrorName, promisify } from 'node:util'
import koffi from 'koffi'
import { HttpError } from './http'
import { resolveWorkspacePath } from './paths'

function entryPath(root: string, path: unknown, createdParents?: string[]): string {
  if (typeof path !== 'string' || path.length > 4096 || isAbsolute(path)) throw new HttpError(400, '请输入工作区相对路径。')
  const parts = path.split('/')
  for (const part of parts) {
    if (!part.trim() || part === '.' || part === '..' || part.includes('\0') ||
        /^(?:\.git|\.DS_Store)$/i.test(part)) throw new HttpError(400, '文件或文件夹名称无效。')
    if (process.platform === 'win32' && (/[<>:"\\|?*\x00-\x1f]|[. ]$/.test(part) ||
        /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part))) throw new HttpError(400, '文件或文件夹名称无效。')
  }
  let folder = root
  for (const part of parts.slice(0, -1)) {
    folder = join(folder, part)
    const info = lstatSync(folder, { throwIfNoEntry: false })
    if (info?.isDirectory()) continue
    if (info || !createdParents) throw new HttpError(400, '父目录不存在或不是普通文件夹。')
    mkdirSync(folder)
    createdParents.push(folder)
  }
  return join(folder, parts[parts.length - 1])
}

// Node's fs.rename replaces an existing destination. Each binding below requests
// a single no-replace rename from the filesystem, including for directories.
function bindExclusiveRename(): (source: string, target: string) => string | undefined {
  if (process.platform === 'win32') {
    const kernel = koffi.load('kernel32.dll')
    const move = kernel.func('int __stdcall MoveFileExW(const char16_t *from, const char16_t *to, uint32_t flags)')
    const lastError = kernel.func('uint32_t __stdcall GetLastError()')
    const codes: Record<number, string> = { 2: 'ENOENT', 3: 'ENOENT', 5: 'EACCES', 17: 'EXDEV', 80: 'EEXIST', 183: 'EEXIST' }
    return (source, target) => {
      if (move(toNamespacedPath(source), toNamespacedPath(target), 0)) return
      const error = lastError()
      // Windows can report ACCESS_DENIED for an existing destination directory.
      if (error === 5 && lstatSync(target, { throwIfNoEntry: false })) return 'EEXIST'
      return codes[error] ?? 'Win32 ' + error
    }
  }
  const libc = koffi.load(null)
  if (process.platform === 'darwin') {
    const rename = libc.func('int renamex_np(const char *from, const char *to, unsigned int flags)')
    const RENAME_EXCL = 4
    return (source, target) => {
      if (rename(source, target, RENAME_EXCL) !== 0) return getSystemErrorName(-koffi.errno())
    }
  }
  if (process.platform === 'linux') {
    const rename = libc.func('int renameat2(int fromFd, const char *from, int toFd, const char *to, unsigned int flags)')
    const AT_FDCWD = -100
    const RENAME_NOREPLACE = 1
    return (source, target) => {
      if (rename(AT_FDCWD, source, AT_FDCWD, target, RENAME_NOREPLACE) !== 0) return getSystemErrorName(-koffi.errno())
    }
  }
  throw new HttpError(400, '当前系统不支持安全移动文件。')
}

let exclusiveRename: ReturnType<typeof bindExclusiveRename>
export function moveEntry(source: string, target: string) {
  if (source === target) {
    lstatSync(source)
    return
  }
  // MoveFileExW can succeed for two names linked to the same file.
  if (source.toLowerCase() !== target.toLowerCase() && lstatSync(target, { throwIfNoEntry: false })) throw new HttpError(409, '已存在同名文件或文件夹。')
  exclusiveRename ??= bindExclusiveRename()
  const code = exclusiveRename(source, target)
  if (code) throw Object.assign(new Error(code), { code })
}

export async function revealWorkspaceEntry(body: Record<string, unknown>) {
  if (process.platform !== 'darwin') throw new HttpError(400, 'Finder 仅适用于 macOS。')
  const root = resolveWorkspacePath(body.workspacePath)
  if (!root) throw new HttpError(400, '请选择工作区。')
  const path = body.path === undefined ? root : entryPath(root, body.path)
  if (!lstatSync(path, { throwIfNoEntry: false })) throw new HttpError(404, '文件或文件夹已不存在。')
  await promisify(execFile)('/usr/bin/open', ['-R', path])
}

function assertEntryParentInside(root: string, target: string) {
  const parent = realpathSync.native(join(target, '..'))
  const fromRoot = relative(root, parent)
  if (isAbsolute(fromRoot) || fromRoot === '..' || fromRoot.startsWith('..' + sep))
    throw new HttpError(400, '文件或文件夹超出当前工作区。')
}

export function changeWorkspaceEntry(body: Record<string, unknown>): { path: string } {
  const root = resolveWorkspacePath(body.workspacePath)
  if (!root) throw new HttpError(400, '请选择工作区。')
  const createdParents: string[] = []
  try {
    if (body.action === 'delete') {
      const target = entryPath(root, body.path)
      assertEntryParentInside(root, target)
      lstatSync(target)
      rmSync(target, { recursive: true })
      return { path: body.path as string }
    }
    if (body.action === 'move') {
      const source = entryPath(root, body.path)
      const target = entryPath(root, body.target)
      moveEntry(source, target)
      return { path: body.target as string }
    }
    if (body.action !== 'createFolder' && body.action !== 'createFile') throw new HttpError(400, '未知的目录操作。')
    const target = entryPath(root, body.path, createdParents)
    if (body.action === 'createFolder') mkdirSync(target)
    else writeFileSync(target, '', { flag: 'wx' })
    return { path: body.path as string }
  } catch (error) {
    for (const parent of createdParents.reverse()) {
      try { rmdirSync(parent) } catch { break }
    }
    if (error instanceof HttpError) throw error
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'EEXIST' || code === 'ENOTEMPTY') throw new HttpError(409, '已存在同名文件或文件夹。')
    if (code === 'ENOENT') throw new HttpError(404, '文件或文件夹已不存在。')
    if (code === 'EINVAL' && body.action === 'move') throw new HttpError(400, '无法移动到此位置。')
    throw new HttpError(400, `目录操作失败（${code ?? '文件错误'}）。`)
  }
}
