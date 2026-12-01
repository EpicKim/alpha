import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { TextContent, ImageContent } from '@mariozechner/pi-ai'
import { maxAttachments, type ChatAttachment, type AttachmentType } from '../shared/chat-attachments'
import type { ManagerMessage } from '../shared/manager'
import { HttpError } from './http'
import type { Store } from './store'

interface LocalAttachment {
  name: string
  mimeType: AttachmentType
  path: string
}
interface LocalImageAttachment extends LocalAttachment { type: 'localImage' }
interface LocalFileAttachment extends LocalAttachment { type: 'localFile' }

export type AttachmentBlock = TextContent | ImageContent | LocalImageAttachment | LocalFileAttachment
export type ModelAttachmentBlock = TextContent | ImageContent

export function detectImageType(bytes: Buffer) {
  if (bytes.length >= 24 && bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) && bytes.toString('ascii', 12, 16) === 'IHDR') return 'image/png'
  if (bytes.length >= 4 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return 'image/jpeg'
  if (bytes.length >= 16 && bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP') return 'image/webp'
  if (bytes.length >= 13 && ['GIF87a', 'GIF89a'].includes(bytes.toString('latin1', 0, 6))) return 'image/gif'
  if (bytes.length >= 26 && bytes.toString('latin1', 0, 2) === 'BM' && bytes.readUInt32LE(10) >= 26 && bytes.readUInt32LE(14) >= 12) return 'image/bmp'
}

function checkFormat(bytes: Buffer, type: AttachmentType) {
  switch (type) {
    case 'image/png':
    case 'image/jpeg':
    case 'image/webp': return detectImageType(bytes) === type
    case 'image/gif': return detectImageType(bytes) === type
    case 'text/plain':
      if (bytes.includes(0)) return false
      try { new TextDecoder('utf-8', { fatal: true }).decode(bytes); return true } catch { return false }
    default: return false
  }
}

/** Called inside the message transaction. Existing references may only be reused from this chat. */
export function saveAttachments(input: unknown, store: Store, messages: ManagerMessage[]): ChatAttachment[] | undefined {
  if (input === undefined) return undefined
  if (!Array.isArray(input) || input.length > maxAttachments) throw new HttpError(400, '每条消息最多添加 4 个附件。')
  const result = input.map(item => {
    if (!item || typeof item !== 'object') throw new HttpError(400, '附件格式无效。')
    if (item.id !== undefined) {
      const found = messages.flatMap(message => message.attachments ?? []).find(att => att.id === item.id)
      if (!found) throw new HttpError(400, '附件不属于当前对话。')
      return found
    }
    const { name, data, type } = item
    if (typeof name !== 'string' || !name.trim() || name.length > 200 || /[\\/\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/u.test(name)) throw new HttpError(400, '附件名称无效。')
    if (typeof data !== 'string') throw new HttpError(400, '附件格式无效。')
    const bytes = Buffer.from(data, 'base64')
    if (!bytes.length || bytes.toString('base64') !== data || !checkFormat(bytes, type)) throw new HttpError(400, '请选择 PNG、JPEG、WebP、GIF 图片或 UTF-8 文本文件。')
    const id = createHash('sha256').update(JSON.stringify([name, type])).update(bytes).digest('hex')
    store.saveAttachment(id, bytes)
    return { id, name, type, size: bytes.length }
  })
  return result.length ? result : undefined
}

// Keep neighboring uploads available when the user compares a new attachment with an earlier one.
export function recentAttachments(messages: ManagerMessage[]) {
  const refs: ChatAttachment[] = []
  const users = messages.filter(item => item.role === 'user').slice(-6).reverse()
  const workspace = users[0]?.workspacePath
  for (const message of users) {
    if (message.workspacePath !== workspace) break
    const batch = (message.attachments ?? []).filter(item => !refs.some(ref => ref.id === item.id))
    if (refs.length + batch.length > maxAttachments) break
    refs.unshift(...batch)
  }
  return refs.length ? refs : undefined
}

export function attachmentBlocks(store: Store, attachments?: ChatAttachment[]): AttachmentBlock[] {
  const blocks: AttachmentBlock[] = []
  for (const ref of attachments ?? []) {
    const path = store.attachmentPath(ref.id)
    if (ref.type === 'text/plain') {
      blocks.push({ type: 'localFile', name: ref.name, mimeType: ref.type, path })
    } else {
      blocks.push({ type: 'localImage', name: ref.name, mimeType: ref.type, path })
    }
  }
  return blocks
}

/** Local attachments stay path-only until the model request needs their bytes. */
export function materializeAttachmentBlocks(blocks: AttachmentBlock[] = []): ModelAttachmentBlock[] {
  return blocks.flatMap(block => {
    if (block.type === 'localImage') {
      return [
        { type: 'text' as const, text: JSON.stringify({ imageAttachment: block.name, path: block.path }) },
        { type: 'image' as const, mimeType: block.mimeType, data: readFileSync(block.path).toString('base64') },
      ]
    }
    if (block.type === 'localFile') {
      return [{ type: 'text' as const, text: JSON.stringify({ fileAttachment: block.name, path: block.path }) }]
    }
    return [block]
  })
}
