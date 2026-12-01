import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { extname, isAbsolute, relative, resolve } from 'node:path'

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
  }
}

export function validateRequest(req: IncomingMessage): URL {
  const host = req.headers.host
  if (!host || !/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(host)) {
    throw new HttpError(403, '此服务仅接受本机连接。')
  }
  const base = new URL(`http://${host}`)
  const url = new URL(req.url ?? '/', base)
  if (url.origin !== base.origin || (req.headers.origin && req.headers.origin !== base.origin)) {
    throw new HttpError(403, '请通过本机工作台访问。')
  }
  if (req.headers['sec-fetch-site'] === 'cross-site' && url.pathname.startsWith('/api/')) {
    throw new HttpError(403, '跨站访问已被拒绝。')
  }
  return url
}

export function json(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  })
  res.end(JSON.stringify(value))
}

export async function readJson(req: IncomingMessage, maxBytes = 4 * 1024 * 1024): Promise<unknown> {
  if (req.headers['content-type']?.split(';')[0]?.trim() !== 'application/json') {
    throw new HttpError(415, '请求需要使用 application/json。')
  }
  const chunks: Buffer[] = []
  let length = 0
  for await (const chunk of req) {
    length += chunk.length
    if (length > maxBytes) throw new HttpError(413, '请求内容过大。')
    chunks.push(chunk)
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new HttpError(400, '请输入有效的 JSON 对象。')
  }
}

export async function readObject(req: IncomingMessage, maxBytes?: number): Promise<Record<string, unknown>> {
  const value = await readJson(req, maxBytes)
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new HttpError(400, '请输入有效的 JSON 对象。')
  }
  return value as Record<string, unknown>
}

const mediaTypes: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
}

export async function serveDist(
  pathname: string,
  req: IncomingMessage,
  res: ServerResponse,
  root: string,
) {
  if (pathname === '/file-preview.json') {
    const { filePreviewRequest } = await import('./file-preview')
    return filePreviewRequest(req, res)
  }
  if (pathname === '/workspace-agents.json') {
    const { workspaceAgentsRequest } = await import('./workspace-agents-http')
    return workspaceAgentsRequest(req, res)
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, '不支持此请求方法。')
  let decoded: string
  try {
    decoded = decodeURIComponent(pathname)
  } catch {
    throw new HttpError(400, '无效的路径。')
  }
  if (/[\0\\:]/.test(decoded)) throw new HttpError(400, '无效的路径。')
  let file = resolve(root, `.${decoded}`)
  const name = relative(root, file)
  if (name.startsWith('..') || isAbsolute(name)) throw new HttpError(404, '文件不存在。')
  if (!extname(file)) file = resolve(root, 'index.html')
  const info = await stat(file).catch(() => null)
  if (!info?.isFile()) throw new HttpError(404, '文件不存在，请先构建应用。')
  res.writeHead(200, {
    'Content-Type': mediaTypes[extname(file)] ?? 'application/octet-stream',
    'Content-Length': info.size,
    'Cache-Control': pathname.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache',
    'X-Content-Type-Options': 'nosniff',
  })
  if (req.method === 'HEAD') return res.end()
  const stream = createReadStream(file)
  res.on('close', () => stream.destroy())
  stream.on('error', () => res.destroy()).pipe(res)
}
