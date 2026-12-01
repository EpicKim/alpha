export type AttachmentType = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif' | 'text/plain'

export interface ChatAttachment {
  id: string
  name: string
  type: AttachmentType
  size: number
}

export interface AttachmentUpload {
  name: string
  type: AttachmentType
  data: string
}

export const maxAttachments = 4

export const attachmentImageTypes: AttachmentType[] = ['image/png', 'image/jpeg', 'image/webp', 'image/gif']

export function isImageAttachment(type: string) {
  return attachmentImageTypes.includes(type as AttachmentType)
}
