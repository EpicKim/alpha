import { createReadStream } from 'node:fs'
import { realpath, stat } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { extname, isAbsolute, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mediaContentTypes, mediaLimits } from '../shared/media'
import { HttpError } from './http'

function insideRoot(root: string, target: string) {
  const name = relative(root, target)
  return name === '' || (!isAbsolute(name) && name !== '..' && !name.startsWith('..' + sep))
}

function requestedPath(value: string) {
  let path = value.trim()
  if (/^file:/i.test(path)) {
    try {
      path = fileURLToPath(path)
    } catch {
      throw new HttpError(400, '无效的文件路径。')
    }
  }
  if (path.includes('\0')) throw new HttpError(400, '无效的文件路径。')
  // Like the Codex app, any absolute file may be shown, but never through a parent reference.
  if (path.replace(/\\/g, '/').split('/').includes('..')) throw new HttpError(403, '文件路径不能包含上级目录。')
  // Reject Windows device namespaces and alternate data streams.
  if (process.platform === 'win32' && (/^[\\/]{2}[?.][\\/]/.test(path) || path.replace(/^[a-z]:/i, '').includes(':'))) {
    throw new HttpError(400, '无效的文件路径。')
  }
  return path
}

/**
 * Resolves a local file or directory. Relative references stay inside the conversation workspace and the
 * project; absolute paths and file URLs may point anywhere on disk, matching the Codex chat viewer.
 * `external` marks files outside both roots, which the request handler only serves to the app itself.
 */
export async function resolveLocalEntry(value: unknown, roots: Array<string | undefined>) {
  if (typeof value !== 'string' || !value.trim() || value.length > 4096) throw new HttpError(400, '缺少文件路径。')
  const allowed: string[] = []
  for (const root of roots) {
    if (!root) continue
    const real = await realpath(root).catch(() => undefined)
    if (real) allowed.push(real)
  }
  const path = requestedPath(value)
  // Prefer literal filenames (including %), then support URI-encoded Markdown targets.
  // fileURLToPath has already decoded file URLs, so never decode those a second time.
  const paths = [path]
  if (!/^file:/i.test(value.trim())) {
    try {
      const decoded = decodeURIComponent(path)
      if (decoded !== path) paths.push(requestedPath(decoded))
    } catch (error) {
      if (error instanceof HttpError) throw error
    }
  }
  // Relative references are tried in workspace-then-project order; absolute ones stand alone.
  const candidates = paths.flatMap(path => isAbsolute(path) ? [path] : allowed.map(root => root + sep + path))
  if (!candidates.length) throw new HttpError(404, '文件不存在。')
  let target: string | undefined
  for (const candidate of candidates) {
    target = await realpath(candidate).catch(() => undefined)
    if (target) break
  }
  if (!target) throw new HttpError(404, '文件不存在。')
  const external = !allowed.some(root => insideRoot(root, target))
  const info = await stat(target).catch(() => undefined)
  if (!info?.isFile() && !info?.isDirectory()) throw new HttpError(404, '文件不存在。')
  return { path: target, size: info.size, external, directory: info.isDirectory() }
}

export async function resolveMediaPath(value: unknown, roots: Array<string | undefined>) {
  const file = await resolveLocalEntry(value, roots)
  if (file.directory) throw new HttpError(404, '文件不存在。')
  // This is a filesystem path: #, ? and percent escapes are literal filename characters.
  const extension = extname(file.path).slice(1).toLowerCase()
  const type = Object.hasOwn(mediaContentTypes, extension) ? mediaContentTypes[extension] : undefined
  if (!type) throw new HttpError(415, '不支持的文件类型。')
  if (file.size > mediaLimits.bytes) throw new HttpError(413, '媒体文件过大，最多 96 MiB。')
  return { ...file, type }
}

function rangeOf(header: string | undefined, size: number) {
  if (!header) return undefined
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header.trim())
  // Unsupported units, malformed syntax and multipart ranges are ignored.
  if (!match || (!match[1] && !match[2])) return undefined
  const total = BigInt(size)
  const first = match[1] ? BigInt(match[1]) : undefined
  const last = match[2] ? BigInt(match[2]) : undefined
  if (first !== undefined && last !== undefined && first > last) return undefined
  if (total === 0n || (first !== undefined && first >= total) || (first === undefined && last === 0n)) return 'invalid' as const
  const start = first ?? (last! >= total ? 0n : total - last!)
  const end = first !== undefined && last !== undefined && last < total ? last : total - 1n
  return { start: Number(start), end: Number(end) }
}

/** Streams one media file, honouring Range so audio and video can seek. */
export async function mediaRequest(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  workspace: string | undefined,
  projectRoot: string,
) {
  if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, '不支持此请求方法。')
  // The chat workspace comes first so relative references resolve next to the conversation.
  const file = await resolveMediaPath(url.searchParams.get('path'), [workspace, projectRoot])
  // Outside the workspace and the project only the app's own pages may read the file. Browsers stamp
  // Sec-Fetch-Site on every subresource request, so another site, and any anonymous client, is refused
  // before a single byte leaves the disk.
  if (file.external) {
    const site = req.headers['sec-fetch-site']
    if (site !== 'same-origin' && site !== 'none') throw new HttpError(403, '工作区外的文件只能在应用内查看。')
  }
  const slice = mediaHeaders(req, res, file.type, file.size)
  if (!slice) return
  streamMediaFile(res, file.path, slice)
}

export function mediaHeaders(req: IncomingMessage, res: ServerResponse, type: string, size: number) {
  // Range only applies to GET. Without validators an If-Range cannot be matched,
  // so return the complete representation instead of a potentially stale slice.
  const range = req.method === 'GET' && req.headers['if-range'] === undefined ? rangeOf(req.headers.range, size) : undefined
  if (range === 'invalid') {
    res.writeHead(416, { 'Content-Range': 'bytes */' + size, 'Content-Length': 0, 'Accept-Ranges': 'bytes', 'Cache-Control': 'private, no-store' })
    return void res.end()
  }
  const start = range ? range.start : 0
  const end = range ? range.end : size - 1
  const length = size === 0 ? 0 : end - start + 1
  res.writeHead(range ? 206 : 200, {
    'Content-Type': type,
    'Content-Length': length,
    'Accept-Ranges': 'bytes',
    ...(range ? { 'Content-Range': 'bytes ' + start + '-' + end + '/' + size } : {}),
    'Cache-Control': 'private, max-age=60',
    'Content-Security-Policy': "sandbox; default-src 'none'; img-src data: blob: 'self'; media-src 'self'",
    // Belt and braces: the browser itself refuses to embed or read this response from another origin.
    'Cross-Origin-Resource-Policy': 'same-origin',
    'X-Content-Type-Options': 'nosniff',
  })
  if (req.method === 'HEAD' || length === 0) return void res.end()
  return { start, end }
}

export function streamMediaFile(res: ServerResponse, path: string, slice: { start: number; end: number }) {
  const stream = createReadStream(path, slice)
  res.on('close', () => stream.destroy())
  stream.on('error', () => res.destroy()).pipe(res)
}
