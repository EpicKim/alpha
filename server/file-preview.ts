import { execFile } from 'node:child_process'
import { open, type FileHandle } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { isAbsolute } from 'node:path'
import { promisify } from 'node:util'
import { HttpError, json, readObject, validateRequest } from './http'
import { resolveLocalEntry } from './media'

const project = fileURLToPath(new URL('../', import.meta.url))
const maxBytes = 1024 * 1024

async function excerptRange(handle: FileHandle, size: number, target: number) {
  const firstLine = Math.max(1, target - 10)
  const buffer = Buffer.allocUnsafe(64 * 1024)
  let start = 0
  let line = 1
  let position = 0
  while (position < size) {
    const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, size - position), position)
    if (!bytesRead) break
    const chunk = buffer.subarray(0, bytesRead)
    for (let i = chunk.indexOf(10); i !== -1; i = chunk.indexOf(10, i + 1)) {
      if (line === target + 10) return { start, end: position + i, firstLine }
      if (++line === firstLine) start = position + i + 1
    }
    position += bytesRead
  }
  if (line < target) throw new HttpError(416, '引用行超出文件范围。')
  return { start, end: position, firstLine }
}

async function openInFinder(path: string) {
  if (process.platform !== 'darwin') throw new HttpError(400, 'Finder 仅适用于 macOS。')
  await promisify(execFile)('/usr/bin/open', ['-a', 'Finder', path], { timeout: 10000 })
}

export async function filePreviewRequest(
  req: IncomingMessage, res: ServerResponse, chatWorkspace?: (id: string) => string, openFolder = openInFinder,
) {
  try {
    validateRequest(req)
    if (req.method !== 'POST') throw new HttpError(405, '不支持此请求方法。')
    if (req.headers['sec-fetch-site'] !== 'same-origin') throw new HttpError(403, '请在工作台内查看文件。')
    const { path, workspace, line, chat, openDirectory } = await readObject(req)
    if (typeof path !== 'string') throw new HttpError(400, '缺少文件路径。')
    const root = typeof chat === 'string' && chatWorkspace
      ? chatWorkspace(chat)
      : typeof workspace === 'string' && isAbsolute(workspace) ? workspace : project
    const name = path.startsWith('~/') ? homedir() + path.slice(1) : path
    const file = await resolveLocalEntry(name, [root])
    if (file.external && !isAbsolute(name) && !/^file:/i.test(name)) throw new HttpError(403, '文件超出当前工作区。')
    if (file.directory) {
      if (openDirectory !== true) throw new HttpError(415, '请选择文本文件。')
      try { await openFolder(file.path) } catch (error) {
        if (error instanceof HttpError) throw error
        throw new HttpError(500, '无法在 Finder 中打开文件夹。')
      }
      return json(res, 200, { opened: true })
    }
    const handle = await open(file.path, 'r')
    try {
      const info = await handle.stat()
      if (!info.isFile()) throw new HttpError(415, '请选择文本文件。')
      const hasLine = typeof line === 'number' && Number.isSafeInteger(line) && line > 0
      const excerpt = info.size > maxBytes && hasLine
      const limitMiB = hasLine ? 16 : 1
      if (info.size > limitMiB * maxBytes) throw new HttpError(413, `???? ${limitMiB} MiB??????`)
      const range = excerpt ? await excerptRange(handle, info.size, line) : { start: 0, end: info.size }
      if (range.end - range.start > maxBytes) throw new HttpError(413, '引用片段超过 1 MiB，无法预览。')
      const bytes = Buffer.alloc(range.end - range.start)
      let offset = 0
      while (offset < bytes.length) {
        const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, range.start + offset)
        if (!bytesRead) break
        offset += bytesRead
      }
      let text: string
      try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, offset))
        if (text.includes('\0')) throw new Error()
      } catch { throw new HttpError(415, '此文件不支持文本预览。') }
      if (hasLine && !excerpt) {
        let start = 0
        for (let current = 1; current < line; current++) {
          const newline = text.indexOf('\n', start)
          if (newline === -1) throw new HttpError(416, '??????????')
          start = newline + 1
        }
      }
      json(res, 200, { text, ...('firstLine' in range && { firstLine: range.firstLine }) })
    } finally { await handle.close() }
  } catch (error) {
    json(res, error instanceof HttpError ? error.status : 500, { error: error instanceof HttpError ? error.message : '无法读取文件。' })
  }
}
