import { t } from './locale'
import { createContext, useContext, useEffect, lazy, Suspense, useState, type ReactNode } from 'react'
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

function FileText({ path, workspace, line, attachmentUrl, name }: FileReference & { name: string }) {
  const chat = useContext(ChatMedia)
  const [content, setContent] = useState<string>()
  const [firstLine, setFirstLine] = useState(1)
  const [error, setError] = useState('')
  useEffect(() => {
    const controller = new AbortController()
    async function load() {
      const response = attachmentUrl ? await fetch(attachmentUrl, { signal: controller.signal }) : await fetch('/file-preview.json', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path, workspace, line, chat }), signal: controller.signal,
      })
      if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || t('无法读取文件。', 'Unable to read file.'))
      const result = attachmentUrl ? { text: await response.text() } : await response.json()
      if (!controller.signal.aborted) { setFirstLine(result.firstLine ?? 1); setContent(result.text) }
    }
    void load().catch(error => { if (!controller.signal.aborted) setError(error.message) })
    return () => controller.abort()
  }, [path, workspace, line, attachmentUrl, chat])
  if (error || !content) return <p className="file-preview-note" role="status">{error || (content === '' ? t('空文件', 'Empty file') : t('正在读取…', 'Reading…'))}</p>
  return <Suspense fallback={<p className="file-preview-note">{t('正在读取…', 'Reading…')}</p>}>
    <PreviewCode text={content} name={name} targetIndex={(line ?? 0) - firstLine} />
  </Suspense>
}

export function FilePreview({ path, workspace, line, attachmentUrl, fromLink = false, onClose }: FileReference & {
  fromLink?: boolean
  onClose: () => void
}) {
  const chat = useContext(ChatMedia)
  const local = path.replace(/\\/g, '/')
  let name = local.split('/').at(-1) || path
  if (fromLink) {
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
        attachmentUrl={attachmentUrl} name={name} />}
  </PreviewModal>
}

function servicePort(url: URL | Location) {
  return url.port || (url.protocol === 'https:' ? '443' : '80')
}

export function PreviewLink({ href, title, children, attachmentUrl }: {
  href: string; title?: string; children: ReactNode; attachmentUrl?: string
}) {
  const workspace = useContext(FileWorkspace)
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
  const position = !external && !attachmentUrl && /(?::(\d+)(?::\d+)?|#L(\d+)(?:-L?\d+)?)$/i.exec(href)
  const path = (position ? href.slice(0, position.index) : href).replace(/^\/(?=[a-z]:\/)/i, '')
  const line = position ? Number(position[1] || position[2]) : undefined
  return <>
    {external ? <a href={href} title={title} aria-haspopup="dialog" onClick={event => {
      if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return
      event.preventDefault(); setOpen(true)
    }}>{children}</a> : <button type="button" className="file-preview-link" title={title || href} aria-label={attachmentUrl ? t('查看 ', 'View ') + href : undefined}
      aria-haspopup="dialog" onClick={event => {
        const selection = window.getSelection()
        if (event.detail > 0 && selection && !selection.isCollapsed && selection.containsNode(event.currentTarget, true)) return
        setOpen(true)
      }}>{children}</button>}
    {open && (external ? <PreviewModal title={title || (typeof children === 'string' ? children : href)} onClose={() => setOpen(false)}
      headingAside={<a className="preview-modal-action" href={href} target="_blank" rel="noopener noreferrer">{web ? t('在新标签页打开', 'Open in new tab') : t('打开链接', 'Open link')}</a>}>
      {web ? <iframe className="web-preview" title={t('网页预览', 'Web preview')} sandbox={sandbox} referrerPolicy="no-referrer" src={href} />
        : <p className="file-preview-note">{href}</p>}
    </PreviewModal> : <FilePreview path={path} workspace={workspace} line={line} attachmentUrl={attachmentUrl} fromLink={!attachmentUrl} onClose={() => setOpen(false)} />)}
  </>
}
