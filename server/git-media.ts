import { pipeline } from 'node:stream/promises'
import { mediaHeaders, streamMediaFile } from './media'
import { execFile, spawn } from 'node:child_process'
import { lstat } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { extname, isAbsolute, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import type { GitChange, GitDiffMedia } from '../shared/git-changes'
import { mediaContentTypes, mediaLimits } from '../shared/media'
import { HttpError } from './http'
import { resolveWorkspacePath } from './paths'

const run = promisify(execFile)
type Source = 'head' | 'index' | 'ours'

function previewType(path: string) {
  const type = mediaContentTypes[extname(path).slice(1).toLowerCase()]
  return typeof type === 'string' ? type : undefined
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

export async function gitDiffMedia(cwd: string, change: GitChange, signal?: AbortSignal) {
  const media: GitDiffMedia[] = []
  if (change.submodule) return media
  async function add(side: GitDiffMedia['side'], path: string, source: Source | 'worktree') {
    const type = previewType(path)
    if (!type) return
    const kind = type.startsWith('image/') ? 'image' : type.startsWith('audio/') ? 'audio' : 'video'
    if (source === 'worktree') {
      const absolute = join(cwd, path)
      const info = await lstat(absolute).catch(() => undefined)
      if (info?.isFile()) media.push({ kind, side, url: '/api/media?' + new URLSearchParams({ path: absolute, v: info.mtimeMs + '-' + info.ctimeMs }) })
    } else {
      const version = await revision(cwd, path, source, signal)
      if (version) media.push({ kind, side, url: '/api/workspaces/git-media?' + new URLSearchParams({ workspacePath: cwd, path, source, version }) })
    }
  }
  const staged = change.group === 'staged'
  if (change.group !== 'untracked' && change.status !== 'A') {
    const before = change.from ?? change.path
    await add('before', before, staged ? 'head' : change.status === 'U' ? 'ours' : 'index')
  }
  if (change.status !== 'D') await add('after', change.path, staged ? 'index' : 'worktree')
  return media
}

export async function gitMediaRequest(req: IncomingMessage, res: ServerResponse, params: URLSearchParams) {
  const site = req.headers['sec-fetch-site']
  if (site !== 'same-origin' && site !== 'none') throw new HttpError(403, 'Git 媒体只能在应用内查看。')
  const cwd = resolveWorkspacePath(params.get('workspacePath'))
  const path = params.get('path') ?? ''
  const source = params.get('source')
  const type = previewType(path)
  if (!cwd || !type || isAbsolute(path) || path.includes('\0') || path.split(/[\\/]/).includes('..') ||
      (source !== 'head' && source !== 'index' && source !== 'ours')) throw new HttpError(400, '无效的媒体路径或版本。')
  const controller = new AbortController()
  res.once('close', () => controller.abort())
  const options = { cwd, signal: controller.signal, timeout: 12000 }
  const oid = await revision(cwd, path, source, controller.signal)
  if (!oid || oid !== params.get('version')) throw new HttpError(404, '媒体版本已变化。')
  const { stdout: size } = await run('git', ['cat-file', '-s', oid], options)
  const total = Number(size)
  if (total > mediaLimits.bytes) throw new HttpError(413, '媒体文件过大，最多 96 MiB。')
  // LFS stores a small pointer in Git. Read only the referenced local object.
  if (total > 0 && total <= 1024) {
    const { stdout: blob } = await run('git', ['cat-file', 'blob', oid], options)
    const pointer = /^version https:\/\/git-lfs\.github\.com\/spec\/v1\noid sha256:([a-f0-9]{64})\nsize (\d+)\n?$/.exec(blob)
    if (pointer) {
      const [, hash, length] = pointer
      const bytes = Number(length)
      if (bytes > mediaLimits.bytes) throw new HttpError(413, '媒体文件过大，最多 96 MiB。')
      const { stdout: dir } = await run('git', ['rev-parse', '--git-common-dir'], options)
      const object = resolve(cwd, dir.replace(/\r?\n$/, ''), 'lfs/objects', hash.slice(0, 2), hash.slice(2, 4), hash)
      const info = await lstat(object).catch(() => undefined)
      if (!info?.isFile() || info.size !== bytes) throw new HttpError(404, '本机缺少此版本的 LFS 媒体。')
      const slice = mediaHeaders(req, res, type, bytes)
      if (slice) streamMediaFile(res, object, slice)
      return
    }
  }
  const range = mediaHeaders(req, res, type, total)
  if (!range) return
  // Playback can apply backpressure for longer than the metadata command timeout.
  const child = spawn('git', ['cat-file', 'blob', oid], { cwd, signal: controller.signal, stdio: ['ignore', 'pipe', 'ignore'] })
  child.on('error', () => res.destroy())
  await pipeline(child.stdout, async function* (chunks) {
    let offset = 0
    for await (const chunk of chunks) {
      const next = offset + chunk.length
      if (next > range.start) yield chunk.subarray(Math.max(0, range.start - offset), range.end + 1 - offset)
      if (next > range.end) break
      offset = next
    }
  }, res).catch(() => res.destroy())
}
