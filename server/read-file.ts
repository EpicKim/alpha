import { imageInputError } from './model-input.js'
import { AsyncLocalStorage } from 'node:async_hooks'
import type { FileHandle } from 'node:fs/promises'
import { detectImageType } from './chat-attachments'
import { maxReadImageBytes, prepareReadImage } from './read-image'

export const readImageSupport = new AsyncLocalStorage<() => boolean | undefined>()
const pageBytes = 50 * 1024
const pageLines = 2000
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const notText = '这不是 UTF-8 文本。二进制或其它编码请用 run_terminal 处理，例如 file、iconv。'

const shellPath = (path: string) => `"${path.replace(/["\\$`]/g, '\\$&')}"`

// A cut at the page limit can land inside a character; step back until it decodes.
function utf8Cut(page: Buffer, end: number) {
  for (let cut = 0; cut < 3 && end > 0; cut++, end--) {
    try { utf8.decode(page.subarray(0, end)); return end } catch {}
  }
  return end
}

// Read only from the original file handle and within its size at open time.
async function readBytes(handle: FileHandle, start: number, length: number, signal?: AbortSignal) {
  const bytes = Buffer.allocUnsafe(length)
  let consumed = 0
  while (consumed < length) {
    signal?.throwIfAborted()
    const { bytesRead } = await handle.read(bytes, consumed, length - consumed, start + consumed)
    if (!bytesRead) throw new Error('文件已变化，请重新读取。')
    consumed += bytesRead
  }
  signal?.throwIfAborted()
  return bytes
}

async function findLineStart(handle: FileHandle, size: number, offset: number, path: string, signal?: AbortSignal) {
  let start = 0
  let line = 1
  while (line < offset && start < size) {
    const chunk = await readBytes(handle, start, Math.min(64 * 1024, size - start), signal)
    let newline = chunk.indexOf(10)
    while (newline !== -1) {
      if (++line === offset) return start + newline + 1
      newline = chunk.indexOf(10, newline + 1)
    }
    start += chunk.length
  }
  if (line < offset) throw new Error(`offset=${offset} 超过文件末尾（共 ${line} 行）。如需末尾内容，用 run_terminal 执行 tail -n 50 ${shellPath(path)}。`)
  return start
}

export async function readWorkspaceFile(handle: FileHandle, size: number, path: string, offset = 1, limit?: number, signal?: AbortSignal) {
  if (!Number.isSafeInteger(offset) || offset < 1 || (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1))) {
    throw new Error('offset 和 limit 必须为正整数。')
  }
  const header = await readBytes(handle, 0, Math.min(26, size), signal)
  const mime = detectImageType(header)
  if (mime) {
    const requireImageSupport = () => {
      const support = readImageSupport.getStore()?.()
      if (!support) throw new Error(imageInputError(support))
    }
    requireImageSupport()
    if (size > maxReadImageBytes) throw new Error(`图片超过 ${maxReadImageBytes / 1024 / 1024} MiB，请缩小后重试。`)
    const image = await prepareReadImage(await readBytes(handle, 0, size, signal), mime, signal)
    signal?.throwIfAborted()
    requireImageSupport()
    return {
      content: [{ type: 'text' as const, text: image.note }, { type: 'image' as const, mimeType: image.mimeType, data: image.data }],
      details: { resultSummary: image.note },
    }
  }
  if (header.includes(0)) throw new Error(notText)

  const start = await findLineStart(handle, size, offset, path, signal)
  const page = await readBytes(handle, start, Math.min(pageBytes + 1, size - start), signal)
  let end = page.length
  let more = end > pageBytes
  let clipped = false
  if (more) {
    end = page.lastIndexOf(10)
    if (end < 0) {
      end = utf8Cut(page, pageBytes)
      clipped = true
    }
  }
  const maxLines = Math.min(limit ?? pageLines, pageLines)
  let newline = page.indexOf(10)
  let lines = 1
  while (newline !== -1 && newline < end) {
    if (lines === maxLines) {
      // Preserve a final newline when the complete file fits the default page.
      if ((limit ?? Infinity) > lines && !more && newline === end - 1) break
      end = newline
      more = true
      break
    }
    lines++
    newline = page.indexOf(10, newline + 1)
  }
  const visible = page.subarray(0, end)
  let content: string
  try {
    if (visible.includes(0)) throw new Error()
    content = utf8.decode(visible)
  } catch { throw new Error(notText) }
  if (clipped) content += `\n\n[第 ${offset} 行超出单页 50 KiB，只返回开头 ${visible.length} 字节。续读该行：run_terminal 执行 tail -c +${start + visible.length + 1} ${shellPath(path)}；或用 offset=${offset + 1} 跳过。]`
  else if (more) content += `\n\n[显示第 ${offset}–${offset + lines - 1} 行。使用 offset=${offset + lines} 继续读取。]`
  return { content: [{ type: 'text' as const, text: content }], details: { resultSummary: `已读取 ${visible.length} 字节` } }
}
