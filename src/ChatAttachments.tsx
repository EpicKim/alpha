import { t } from './locale'
import { FileText, X } from 'lucide-react'
import { attachmentImageTypes, maxAttachments, type AttachmentUpload, type ChatAttachment } from '../shared/chat-attachments'
import { PreviewLink } from './FilePreview'
import { AttachmentImage } from './Media'
import './chat-attachments.css'

export const attachmentAccept = 'image/png,image/jpeg,image/webp,image/gif,text/*,.md,.json,.yaml,.yml,.toml,.log,.csv,.ts,.tsx,.js,.jsx,.py,.sh,.xml'
type DraftAttachment = AttachmentUpload & { size: number }
export type ComposerAttachment = DraftAttachment | ChatAttachment

const imageTypes: string[] = attachmentImageTypes
export async function readAttachments(files: File[], existing: ComposerAttachment[]): Promise<DraftAttachment[]> {
  if (files.length + existing.length > maxAttachments) throw new Error(t('每条消息最多添加 4 个附件。', 'You can add up to 4 attachments per message.'))
  return Promise.all(files.map(async file => {
    const type = imageTypes.includes(file.type) ? file.type as AttachmentUpload['type'] : 'text/plain'
    if (!file.size) throw new Error(file.name + t(' 是空文件。', ' is empty.'))
    if (type === 'text/plain') {
      try {
        if (new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer()).includes('\0')) throw new Error()
      } catch { throw new Error(t('请选择 PNG、JPEG、WebP、GIF 图片或 UTF-8 文本文件。', 'Choose a PNG, JPEG, WebP, GIF, or UTF-8 text file.')) }
    }
    const data = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader()
      reader.onerror = () => reject(new Error(t('附件读取失败。', 'Unable to read attachment.')))
      reader.onload = () => resolve(String(reader.result).split(',')[1])
      reader.readAsDataURL(file)
    })
    return { name: file.name, type, size: file.size, data }
  }))
}

export function ChatAttachments({ chatId, items, remove }: {
  chatId: string; items?: ComposerAttachment[]; remove?: (index: number) => void
}) {
  if (!items?.length) return null
  return <ul className="chat-attachments" aria-label={t('附件', 'Attachments')}>{items.map((item, index) => {
    const saved = 'id' in item
    const url = saved ? '/api/manager/chats/' + encodeURIComponent(chatId) + '/attachments/' + item.id : 'data:' + item.type + ';base64,' + item.data
    return <li key={index} className={imageTypes.includes(item.type) ? 'chat-attachment-image' : undefined}>
      {imageTypes.includes(item.type)
        ? <AttachmentImage url={url} name={item.name} />
        : saved
          ? <PreviewLink href={item.name} attachmentUrl={url}><FileText size={16} aria-hidden="true" /></PreviewLink>
          : <FileText size={16} aria-hidden="true" />}
      <span className="chat-attachment-name">{item.name}</span>
      {remove && <button type="button" aria-label={t('移除 ', 'Remove ') + item.name} onClick={() => remove(index)}><X size={14} /></button>}
    </li>
  })}</ul>
}
