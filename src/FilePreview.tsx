import { t } from './locale'
import { createContext, useContext, useEffect, useRef, lazy, Suspense, useState, type ReactNode } from 'react'
import { mediaKind } from '../shared/media'
import { ChatMedia, Lightbox } from './Media'
import { PreviewModal } from './ui'

const PreviewCode = lazy(() => import('./PreviewCode'))

export const FileWorkspace = createContext('')

interface FileReference {
  path: string
  workspace: string
  line?: number
  attachmentUrl?: string
}

interface PreviewResult {
  text?: string
  firstLine?: number
  error?: string
  opened?: boolean
}

async function readPreview({ path, workspace, line, attachmentUrl }: FileReference, chat: string | undefined,
  openDirectory: boolean, signal?: AbortSignal): Promise<PreviewResult> {
  try {
    const response = attachmentUrl ? await fetch(attachmentUrl, { signal }) : await fetch('/file-preview.json', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path, workspace, line, chat, openDirectory }), signal,
    })
    if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || t('无法读取文件。', 'Unable to read file.'))
    return attachmentUrl ? { text: await response.text() } : await response.json()
  } catch (error) {
    return { error: error instanceof Error ? error.message : t('无法读取文件。', 'Unable to read file.') }
  }
}

function FileText({ path, workspace, line, attachmentUrl, name, preview }: FileReference & { name: string; preview?: PreviewResult }) {
  const chat = useContext(ChatMedia)
  const [content, setContent] = useState<PreviewResult>({})
  useEffect(() => {
    if (preview) return
    const controller = new AbortController()
    void readPreview({ path, workspace, line, attachmentUrl }, chat, false, controller.signal).then(result => {
      if (!controller.signal.aborted) setContent(result)
    })
    return () => controller.abort()
  }, [path, workspace, line, attachmentUrl, chat, preview])
  const { text, error, firstLine = 1 } = preview ?? content
  if (error || !text) return <p className="file-preview-note" role="status">{error || (text === '' ? t('空文件', 'Empty file') : t('正在读取…', 'Reading…'))}</p>
  return <Suspense fallback={<p className="file-preview-note">{t('正在读取…', 'Reading…')}</p>}>
    <PreviewCode text={text} name={name} targetIndex={(line ?? 0) - firstLine} />
  </Suspense>
}

export function FilePreview({ path, workspace, line, attachmentUrl, preview, onClose }: FileReference & {
  preview?: PreviewResult
  onClose: () => void
}) {
  const chat = useContext(ChatMedia)
  const local = path.replace(/\\/g, '/')
  let name = local.split('/').at(-1) || path
  if (preview) {
    try { name = decodeURIComponent(name) } catch { /* Literal percent in a filename. */ }
  }
  // Directory entries are literal names, so '#' and '?' are part of the filename.
  const kind = attachmentUrl ? undefined : mediaKind(encodeURIComponent(name))
  const absolute = /^(?:\/|[a-z]:\/|file:)/i.test(local) || !workspace ? path : workspace.replace(/[\\/]$/, '') + '/' + path
  const url = kind ? '/api/media?' + new URLSearchParams({ path: absolute, ...(chat && { chat }) }) : ''
  if (kind === 'image') return <Lightbox url={url} caption={name} close={onClose} />
  return <PreviewModal title={name + (line ? t(` · 第 ${line} 行`, ` · Line ${line}`) : '')} onClose={onClose}>
    {kind === 'video' ? <video className="file-preview-player" src={url} controls />
      : kind === 'audio' ? <div className="file-preview-audio"><audio src={url} controls /></div>
      : <FileText key={JSON.stringify([path, workspace, attachmentUrl])} path={path} workspace={workspace} line={line}
        attachmentUrl={attachmentUrl} name={name} preview={preview} />}
  </PreviewModal>
}

function LocalLink({ path, workspace, line, attachmentUrl, title, children }: FileReference & { title: string; children: ReactNode }) {
  const chat = useContext(ChatMedia)
  const [preview, setPreview] = useState<PreviewResult | 'pending' | 'attachment'>()
  const pending = preview === 'pending'
  return <>
    <button type="button" className="file-preview-link" title={title} aria-label={attachmentUrl ? t('查看 ', 'View ') + path : undefined}
      aria-haspopup="dialog" aria-busy={pending} onClick={async event => {
        const selection = window.getSelection()
        if (pending || (event.detail > 0 && selection && !selection.isCollapsed && selection.containsNode(event.currentTarget, true))) return
        if (attachmentUrl) return setPreview('attachment')
        // Opening Finder is a click action. Replaying a preview effect must never open it again.
        setPreview('pending')
        const result = await readPreview({ path, workspace, line }, chat, true)
        setPreview(result.opened ? undefined : result)
      }}>{children}</button>
    {preview && !pending && <FilePreview path={path} workspace={workspace} line={line} attachmentUrl={attachmentUrl}
      preview={preview === 'attachment' ? undefined : preview} onClose={() => setPreview(undefined)} />}
  </>
}

function WebPreview({ href, sandbox }: { href: string; sandbox: string }) {
  const frame = useRef<HTMLIFrameElement>(null)
  useEffect(() => {
    const iframe = frame.current
    if (!iframe) return
    const fit = () => {
      try {
        const document = iframe.contentDocument
        if (!document) return
        const height = Math.min(Math.max(document.documentElement.scrollHeight, document.body?.scrollHeight ?? 0), 772)
        if (!height) return
        iframe.style.height = height + 'px'
        const dialog = iframe.closest('dialog')
        if (dialog) dialog.style.height = Math.min(height + 67, window.innerHeight * .75 + 52, window.innerHeight - 40) + 'px'
      } catch {
        // Cross-origin pages keep the normal viewport-sized preview.
      }
    }
    iframe.addEventListener('load', fit)
    return () => iframe.removeEventListener('load', fit)
  }, [href])
  return <iframe ref={frame} className="web-preview" title={t('网页预览', 'Web preview')} sandbox={sandbox} referrerPolicy="no-referrer" src={href} />
}

function servicePort(url: URL | Location) {
  return url.port || (url.protocol === 'https:' ? '443' : '80')
}

export function PreviewLink({ href, title, children, attachmentUrl }: {
  href: string; title?: string; children: ReactNode; attachmentUrl?: string
}) {
  const workspace = useContext(FileWorkspace)
  const chat = useContext(ChatMedia)
  const [open, setOpen] = useState(false)
  if (!attachmentUrl && (href === '#settings/providers' || href === '#settings/permissions')) {
    return <a href={href} title={title} aria-haspopup="dialog">{children}</a>
  }
  const web = !attachmentUrl && /^(?:https?:\/\/|\/\/|#)/i.test(href)
  const url = web ? URL.parse(href, window.location.href) : null
  const http = url && (url.protocol === 'http:' || url.protocol === 'https:')
  const loopback = http && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if (http && !loopback && url.origin !== window.location.origin) {
    return <a href={url.href} title={title} target="_blank" rel="noopener noreferrer">{children}</a>
  }
  // Keep Alpha's own service isolated, including when reached through another loopback alias.
  const sandbox = loopback && servicePort(url) !== servicePort(window.location)
    ? 'allow-scripts allow-forms allow-same-origin' : 'allow-scripts allow-forms'
  const external = web || (!attachmentUrl && /^(?:mailto|tel):/i.test(href))
  if (!external) {
    const position = !attachmentUrl && /(?::(\d+)(?::\d+)?|#L(\d+)(?:-L?\d+)?)$/i.exec(href)
    const path = (position ? href.slice(0, position.index) : href).replace(/^\/(?=[a-z]:\/)/i, '')
    const line = position ? Number(position[1] || position[2]) : undefined
    return <LocalLink key={JSON.stringify([href, workspace, chat, attachmentUrl])} path={path} workspace={workspace}
      line={line} attachmentUrl={attachmentUrl} title={title || href}>{children}</LocalLink>
  }
  return <>
    <a href={href} title={title} aria-haspopup="dialog" onClick={event => {
      if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return
      event.preventDefault(); setOpen(true)
    }}>{children}</a>
    {open && <PreviewModal className={web ? 'web-preview-modal' : ''} title={title || (typeof children === 'string' ? children : href)} onClose={() => setOpen(false)}
      headingAside={<a className="preview-modal-action" href={href} target="_blank" rel="noopener noreferrer">{web ? t('在新标签页打开', 'Open in new tab') : t('打开链接', 'Open link')}</a>}>
      {web ? <WebPreview href={href} sandbox={sandbox} />
        : <p className="file-preview-note">{href}</p>}
    </PreviewModal>}
  </>
}
