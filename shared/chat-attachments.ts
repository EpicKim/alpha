export type AttachmentType = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif' | 'text/plain' | 'application/octet-stream'

export interface ChatAttachment {
  id: string
  name: string
  type: AttachmentType
  size: number
}

export interface AttachmentUpload {
  name: string
  type: string
  data: string
}

export const maxAttachments = 4

const attachmentImageTypes: readonly string[] = ['image/png', 'image/jpeg', 'image/webp', 'image/gif']

export function isImageAttachment(type: string) {
  return attachmentImageTypes.includes(type)
}
