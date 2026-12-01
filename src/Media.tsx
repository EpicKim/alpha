import { t } from './locale'
import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react'
import { PreviewModal } from './ui'
import { ImageOff } from 'lucide-react'
import { mediaKind } from '../shared/media'


const ChatMedia = createContext<string | undefined>(undefined)

/** Makes the surrounding chat id available to Markdown media so relative paths resolve in its workspace. */
export function MediaScope({ chatId, children }: { chatId?: string; children: ReactNode }) {
  return <ChatMedia.Provider value={chatId}>{children}</ChatMedia.Provider>
}

const external = /^(https?:|blob:)/i
const rasterData = /^data:image\/(?:png|jpeg|webp|gif|avif|bmp);base64,/i

export function safeMediaSource(value: string) {
  return !/^[a-z][a-z\d+.-]*:/i.test(value) || external.test(value) || rasterData.test(value)
    || /^file:\/\//i.test(value) || /^[a-z]:[\\/]/i.test(value)
}

/** Remote, data and API URLs pass through; file paths are proxied through the workspace media route. */
export function mediaUrl(src: string, chatId?: string): string {
  const value = src.trim()
  if (!value || !safeMediaSource(value)) return ''
  if (external.test(value) || rasterData.test(value) || value.startsWith('/api/')) return value
  if (value.startsWith('//')) return 'https:' + value
  const params = new URLSearchParams({ path: value })
  if (chatId) params.set('chat', chatId)
  return '/api/media?' + params
}

export function Lightbox({ url, caption, close }: { url: string; caption?: string; close: () => void }) {
  return <PreviewModal title={caption || t('查看图片', 'View image')} onClose={close}
    headingAside={<a className="preview-modal-action" href={url} target="_blank" rel="noreferrer">{t('原图', 'Original image')}</a>}>
    <img className="media-full-image" src={url} alt={caption || ''} />
  </PreviewModal>
}

function Unavailable({ src, label, chatId }: { src: string; label?: string; chatId?: string }) {
  return <a className="media-missing" href={mediaUrl(src, chatId)} target="_blank" rel="noreferrer">
    <ImageOff size={15} aria-hidden="true" />{label || t('无法显示此文件', 'Unable to display this file')}
  </a>
}

function MediaImage({ src, label, chatId }: { src: string; label?: string; chatId?: string }) {
  const [open, setOpen] = useState(false)
  const [failed, setFailed] = useState(false)
  const url = mediaUrl(src, chatId)
  const close = useCallback(() => setOpen(false), [])
  useEffect(() => { setFailed(false); setOpen(false) }, [url])
  if (!url || failed) return <Unavailable src={src} label={label} chatId={chatId} />
  return <>
    <button type="button" className="media-image" onClick={() => setOpen(true)}
      aria-label={(label || t('图片', 'Image')) + t('，点击放大', ', click to enlarge')} title={label}>
      <img src={url} alt={label || ''} loading="lazy" decoding="async" onError={() => setFailed(true)} />
    </button>
    {open && <Lightbox url={url} caption={label} close={close} />}
  </>
}

function MediaAudio({ src, label, chatId }: { src: string; label?: string; chatId?: string }) {
  const [failed, setFailed] = useState(false)
  const url = mediaUrl(src, chatId)
  useEffect(() => setFailed(false), [url])
  if (!url || failed) return <Unavailable src={src} label={label} chatId={chatId} />
  return <span className="media-audio">
    <audio controls preload="metadata" src={url} onError={() => setFailed(true)} aria-label={label || t('音频', 'Audio')} />
    {label && <span className="media-caption">{label}</span>}
  </span>
}

function MediaVideo({ src, label, chatId }: { src: string; label?: string; chatId?: string }) {
  const [failed, setFailed] = useState(false)
  const url = mediaUrl(src, chatId)
  useEffect(() => setFailed(false), [url])
  if (!url || failed) return <Unavailable src={src} label={label} chatId={chatId} />
  return <span className="media-video">
    <video controls playsInline preload="metadata" src={url} onError={() => setFailed(true)} aria-label={label || t('视频', 'Video')} />
    {label && <span className="media-caption">{label}</span>}
  </span>
}

/** Renders a Markdown image or media link; returns null for targets that are not media. */
export function MediaBlock({ src, alt, as }: { src?: string; alt?: string; as?: 'image' | 'audio' | 'video' }) {
  const chatId = useContext(ChatMedia)
  const kind = src ? mediaKind(src) ?? as : undefined
  if (!src || !kind) return null
  if (kind === 'image') return <MediaImage src={src} label={alt} chatId={chatId} />
  if (kind === 'audio') return <MediaAudio src={src} label={alt} chatId={chatId} />
  return <MediaVideo src={src} label={alt} chatId={chatId} />
}

/** Thumbnail used by composer and transcript attachments; reuses the shared lightbox. */
export function AttachmentImage({ url, name }: { url: string; name: string }) {
  const [open, setOpen] = useState(false)
  const close = useCallback(() => setOpen(false), [])
  return <>
    <button type="button" className="media-thumb" onClick={() => setOpen(true)} aria-label={t('查看 ', 'View ') + name}>
      <img src={url} alt="" loading="lazy" />
    </button>
    {open && <Lightbox url={url} caption={name} close={close} />}
  </>
}
