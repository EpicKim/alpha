import { isUtf8 } from 'node:buffer'
import { createHash } from 'node:crypto'
import type { TextContent, ImageContent } from '@earendil-works/pi-ai/compat'
import { maxAttachments, type ChatAttachment, type AttachmentType } from '../shared/chat-attachments'
import type { ManagerMessage } from '../shared/manager'
import { HttpError } from './http'
import type { Store } from './store'

export type AttachmentBlock = TextContent | ImageContent

export function detectImageType(bytes: Buffer) {
  if (bytes.length >= 24 && bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) && bytes.toString('ascii', 12, 16) === 'IHDR') return 'image/png'
  if (bytes.length >= 4 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return 'image/jpeg'
  if (bytes.length >= 16 && bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP') return 'image/webp'
  if (bytes.length >= 13 && ['GIF87a', 'GIF89a'].includes(bytes.toString('latin1', 0, 6))) return 'image/gif'
  if (bytes.length >= 26 && bytes.toString('latin1', 0, 2) === 'BM' && bytes.readUInt32LE(10) >= 26 && bytes.readUInt32LE(14) >= 12) return 'image/bmp'
}

function storedType(bytes: Buffer, name: string, mime: string): AttachmentType {
  const mediaType = mime.split(';', 1)[0].trim().toLowerCase()
  if (!mediaType || mediaType === 'application/octet-stream' || mediaType.startsWith('image/')) {
    const image = detectImageType(bytes)
    if (image && image !== 'image/bmp') return image
  }
  const textCandidate = !mediaType || mediaType.startsWith('text/') || /[+/](?:json|xml)$/.test(mediaType)
    || /\.(?:md|json|ya?ml|toml|log|csv|tsx?|jsx?|py|sh|xml)$/i.test(name)
  if (textCandidate && !bytes.includes(0) && isUtf8(bytes)) return 'text/plain'
  return 'application/octet-stream'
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
    const { name, data } = item
    if (typeof name !== 'string' || !name.trim() || name.length > 200 || /[\\/\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/u.test(name)) throw new HttpError(400, '附件名称无效。')
    if (typeof data !== 'string' || typeof item.type !== 'string') throw new HttpError(400, '附件格式无效。')
    const bytes = Buffer.from(data, 'base64')
    if (bytes.toString('base64') !== data) throw new HttpError(400, '附件数据无效。')
    const type = storedType(bytes, name, item.type)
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

export function attachmentBlocks(store: Store, attachments: ChatAttachment[] = []): TextContent[] {
  return attachments.map(ref => ({
    type: 'text',
    text: JSON.stringify({ fileAttachment: ref.name, path: store.attachmentPath(ref.id) }),
  }))
}
