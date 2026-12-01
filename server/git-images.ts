import { execFile, spawn } from 'node:child_process'
import { lstat } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { extname, isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'
import type { GitChange, GitDiffImage } from '../shared/git-changes'
import { mediaContentTypes, mediaLimits } from '../shared/media'
import { HttpError } from './http'
import { resolveWorkspacePath } from './paths'

const run = promisify(execFile)
type Source = 'head' | 'index' | 'ours'

function imageType(path: string) {
  const type = mediaContentTypes[extname(path).slice(1).toLowerCase()]
  return typeof type === 'string' && type.startsWith('image/') ? type : undefined
}

async function revision(cwd: string, path: string, source: Source, signal?: AbortSignal) {
  const head = source === 'head'
  const args = head ? ['ls-tree', '-z', 'HEAD'] : ['ls-files', '-z', '--stage']
  const { stdout } = await run('git', ['--literal-pathspecs', ...args, '--', path], { cwd, signal, timeout: 12000 })
  for (const line of stdout.split('\0')) {
    const tab = line.indexOf('\t')
    if (line.slice(tab + 1) !== path) continue
    const [mode, objectOrType, stageOrObject] = line.slice(0, tab).split(' ')
    if (mode !== '100644' && mode !== '100755') continue
    if (head) return stageOrObject
    if (stageOrObject === (source === 'ours' ? '2' : '0')) return objectOrType
  }
}

export async function gitDiffImages(cwd: string, change: GitChange, signal?: AbortSignal) {
  const images: GitDiffImage[] = []
  if (change.submodule) return images
  async function add(side: GitDiffImage['side'], path: string, source: Source | 'worktree') {
    if (!imageType(path)) return
    if (source === 'worktree') {
      const absolute = join(cwd, path)
      const info = await lstat(absolute).catch(() => undefined)
      if (info?.isFile()) images.push({ side, url: '/api/media?' + new URLSearchParams({ path: absolute, v: info.mtimeMs + '-' + info.ctimeMs }) })
    } else {
      const version = await revision(cwd, path, source, signal)
      if (version) images.push({ side, url: '/api/workspaces/git-image?' + new URLSearchParams({ workspacePath: cwd, path, source, version }) })
    }
  }
  const staged = change.group === 'staged'
  if (change.group !== 'untracked' && change.status !== 'A') {
    const before = change.from ?? change.path
    await add('before', before, staged ? 'head' : change.status === 'U' ? 'ours' : 'index')
  }
  if (change.status !== 'D') await add('after', change.path, staged ? 'index' : 'worktree')
  return images
}

export async function gitImageRequest(req: IncomingMessage, res: ServerResponse, params: URLSearchParams) {
  const site = req.headers['sec-fetch-site']
  if (site !== 'same-origin' && site !== 'none') throw new HttpError(403, 'Git 图片只能在应用内查看。')
  const cwd = resolveWorkspacePath(params.get('workspacePath'))
  const path = params.get('path') ?? ''
  const source = params.get('source')
  const type = imageType(path)
  if (!cwd || !type || isAbsolute(path) || path.includes('\0') || path.split(/[\\/]/).includes('..') ||
      (source !== 'head' && source !== 'index' && source !== 'ours')) throw new HttpError(400, '无效的图片路径或版本。')
  const controller = new AbortController()
  res.once('close', () => controller.abort())
  const options = { cwd, signal: controller.signal, timeout: 12000 }
  const oid = await revision(cwd, path, source, controller.signal)
  if (!oid || oid !== params.get('version')) throw new HttpError(404, '图片版本已变化。')
  const { stdout: size } = await run('git', ['cat-file', '-s', oid], options)
  if (Number(size) > mediaLimits.bytes) throw new HttpError(413, '媒体文件过大，最多 96 MiB。')
  res.writeHead(200, {
    'Content-Type': type, 'Content-Length': Number(size), 'Cache-Control': 'private, max-age=60',
    'Content-Security-Policy': "sandbox; default-src 'none'; img-src data:",
    'Cross-Origin-Resource-Policy': 'same-origin', 'X-Content-Type-Options': 'nosniff',
  })
  const child = spawn('git', ['cat-file', 'blob', oid], { ...options, stdio: ['ignore', 'pipe', 'ignore'] })
  child.on('error', () => res.destroy())
  child.stdout.pipe(res)
}
