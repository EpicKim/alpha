import { t } from './locale'
import { FileText, X } from 'lucide-react'
import { isImageAttachment, maxAttachments, type AttachmentUpload, type ChatAttachment } from '../shared/chat-attachments'
import { PreviewLink } from './FilePreview'
import { AttachmentImage } from './Media'
import { zipFolder } from './zip-folder'
import './chat-attachments.css'

type DraftAttachment = AttachmentUpload & { size: number }
export type ComposerAttachment = DraftAttachment | ChatAttachment

export async function readAttachments(files: File[] | DataTransferItem[], existing: ComposerAttachment[]): Promise<DraftAttachment[]> {
  if (files.length + existing.length > maxAttachments) throw new Error(t('每条消息最多添加 4 个附件。', 'You can add up to 4 attachments per message.'))
  // Capture every source synchronously while the drop event still grants access.
  const sources = files.map(item => {
    if (item instanceof File) return item
    const entry = item.webkitGetAsEntry()
    if (entry?.isDirectory) return entry as FileSystemDirectoryEntry
    const file = item.getAsFile()
    if (!file) throw new Error(t('附件读取失败。', 'Unable to read attachment.'))
    return file
  })
  return Promise.all(sources.map(async source => {
    const file = source instanceof File ? source : await zipFolder(source)
    const data = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader()
      reader.onerror = () => reject(new Error(t('附件读取失败。', 'Unable to read attachment.')))
      reader.onload = () => {
        const url = reader.result as string
        resolve(url.slice(url.lastIndexOf(',') + 1))
      }
      reader.readAsDataURL(file)
    })
    return { name: file.name, type: file.type, size: file.size, data }
  }))
}

export function ChatAttachments({ chatId, items, remove }: {
  chatId: string; items?: ComposerAttachment[]; remove?: (index: number) => void
}) {
  if (!items?.length) return null
  return <ul className="chat-attachments" aria-label={t('附件', 'Attachments')}>{items.map((item, index) => {
    const saved = 'id' in item
    const url = saved ? '/api/manager/chats/' + encodeURIComponent(chatId) + '/attachments/' + item.id : undefined
    const image = isImageAttachment(item.type)
    const download = saved && item.type === 'application/octet-stream'
    return <li key={index} className={image ? 'chat-attachment-image' : undefined}>
      {image
        ? <AttachmentImage url={saved ? url! : 'data:' + item.type + ';base64,' + item.data} name={item.name} />
        : saved && !download
          ? <PreviewLink href={item.name} attachmentUrl={url}><FileText size={16} aria-hidden="true" /></PreviewLink>
          : <FileText size={16} aria-hidden="true" />}
      {download ? <a className="chat-attachment-name" href={url} download={item.name} title={t('下载 ', 'Download ') + item.name}>{item.name}</a>
        : <span className="chat-attachment-name">{item.name}</span>}
      {remove && <button type="button" aria-label={t('移除 ', 'Remove ') + item.name} onClick={() => remove(index)}><X size={14} /></button>}
    </li>
  })}</ul>
}
