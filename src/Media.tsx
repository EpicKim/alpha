import { t } from './locale'
import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react'
import { WorkspaceMenu } from './WorkspaceMenu'
import { PreviewModal } from './ui'
import { ImageOff } from 'lucide-react'
import { mediaKind } from '../shared/media'


export const ChatMedia = createContext<string | undefined>(undefined)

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

async function imagePng(url: string) {
  const response = await fetch(url)
  if (!response.ok) throw new Error('Image unavailable')
  const blob = await response.blob()
  if (blob.type === 'image/png') return blob
  const image = new Image()
  image.src = URL.createObjectURL(blob)
  try {
    await image.decode()
    const canvas = document.createElement('canvas')
    canvas.width = image.naturalWidth
    canvas.height = image.naturalHeight
    const context = canvas.getContext('2d')
    if (!context) throw new Error('Canvas unavailable')
    context.drawImage(image, 0, 0)
    return await new Promise<Blob>((resolve, reject) => canvas.toBlob(png => png ? resolve(png) : reject(new Error('PNG conversion failed')), 'image/png'))
  } finally { URL.revokeObjectURL(image.src) }
}

function writeImage(url: string) {
  return navigator.clipboard.write([new ClipboardItem({ 'image/png': imagePng(url) })])
}

export function Lightbox({ url, caption, close }: { url: string; caption?: string; close: () => void }) {
  const [status, setStatus] = useState<'idle' | 'copying' | 'copied' | 'failed'>('idle')
  async function copyImage() {
    setStatus('copying')
    try {
      await writeImage(url)
      setStatus('copied')
    } catch { setStatus('failed') }
  }
  return <PreviewModal title={caption || t('查看图片', 'View image')} onClose={close}
    headingAside={<><button type="button" className="preview-modal-action" onClick={copyImage} disabled={status === 'copying'} aria-live="polite">
      {status === 'copied' ? t('已复制', 'Copied') : status === 'failed' ? t('复制失败，重试', 'Copy failed, retry') : t('复制图片', 'Copy image')}
    </button><a className="preview-modal-action" href={url} target="_blank" rel="noreferrer">{t('原图', 'Original image')}</a></>}>
    <img className="media-full-image" src={url} alt={caption || ''} />
  </PreviewModal>
}

function Unavailable({ src, label, chatId }: { src: string; label?: string; chatId?: string }) {
  return <a className="media-missing" href={mediaUrl(src, chatId)} target="_blank" rel="noreferrer">
    <ImageOff size={15} aria-hidden="true" />{label || t('无法显示此文件', 'Unable to display this file')}
  </a>
}

function ImageThumbnail({ url, caption, label, className, children }: {
  url: string; caption?: string; label: string; className: string; children: ReactNode
}) {
  const [open, setOpen] = useState(false)
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null)
  const [failed, setFailed] = useState(false)
  const close = useCallback(() => setOpen(false), [])
  async function copy() {
    try { await writeImage(url) }
    catch { setFailed(true) }
  }
  return <>
    <button type="button" className={className} onClick={() => setOpen(true)} aria-label={label} title={caption}
      aria-haspopup="menu" aria-expanded={menu !== null}
      onContextMenu={event => {
        // The browser can copy a displayed cross-origin image even when fetch is blocked by CORS.
        if (event.target instanceof HTMLImageElement) {
          const source = new URL(event.target.currentSrc || event.target.src)
          if (/^https?:$/.test(source.protocol) && source.origin !== location.origin) return
        }
        event.preventDefault()
        setFailed(false)
        setMenu({ x: event.clientX, y: event.clientY })
      }} onKeyDown={event => {
        if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return
        event.preventDefault()
        const rect = event.currentTarget.getBoundingClientRect()
        setFailed(false)
        setMenu({ x: rect.left, y: rect.bottom })
      }}>{children}</button>
    {menu && <WorkspaceMenu {...menu} label={t('图片操作', 'Image actions')} onClose={() => setMenu(null)}
      items={[{ label: t('复制图片', 'Copy image'), action: copy }]} />}
    {failed && <span role="alert">{t('复制图片失败', 'Could not copy image')}</span>}
    {open && <Lightbox url={url} caption={caption} close={close} />}
  </>
}

function MediaImage({ src, label, chatId }: { src: string; label?: string; chatId?: string }) {
  const [failed, setFailed] = useState(false)
  const url = mediaUrl(src, chatId)
  useEffect(() => setFailed(false), [url])
  if (!url || failed) return <Unavailable src={src} label={label} chatId={chatId} />
  return <ImageThumbnail key={url} url={url} className="media-image" caption={label}
    label={(label || t('图片', 'Image')) + t('，点击放大', ', click to enlarge')}>
    <img src={url} alt={label || ''} loading="lazy" decoding="async" onError={() => setFailed(true)} />
  </ImageThumbnail>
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
  return <ImageThumbnail key={url} url={url} className="media-thumb" caption={name} label={t('查看 ', 'View ') + name}>
    <img src={url} alt="" loading="lazy" />
  </ImageThumbnail>
}
