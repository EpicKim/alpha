import { getLanguage, t } from './locale'
import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import Markdown, { defaultUrlTransform, type Components, type ExtraProps } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { Check, ChevronRight, Copy } from 'lucide-react'
import { MediaBlock, safeMediaSource } from './Media'
import { mediaKind } from '../shared/media'
import { PreviewLink } from './FilePreview'

export function CopyText({ label, getText }: { label: string; getText: () => string }) {
  const [feedback, setFeedback] = useState('')
  const timeout = useRef<ReturnType<typeof setTimeout>>(undefined)
  useEffect(() => () => clearTimeout(timeout.current), [])
  async function copy() {
    try {
      await navigator.clipboard.writeText(getText())
      setFeedback('copied')
    } catch {
      setFeedback('failed')
    }
    clearTimeout(timeout.current)
    timeout.current = setTimeout(() => setFeedback(''), 2000)
  }
  return <button type="button" className="agent-copy" aria-label={label} title={label} onClick={copy}>
    {feedback === 'copied' ? <Check size={13} /> : <Copy size={13} />}
    <span aria-live="polite">{feedback === 'copied' ? t('已复制', 'Copied') : feedback === 'failed' ? t('复制失败', 'Copy failed') : label}</span>
  </button>
}

function CodeBlock({ node, children }: ExtraProps & { children?: ReactNode }) {
  const [expanded, setExpanded] = useState(true)
  const pre = useRef<HTMLPreElement>(null)
  const code = node?.children[0]
  const classes = code?.type === 'element' ? code.properties.className : undefined
  const language = Array.isArray(classes) && classes.find(value => String(value).startsWith('language-'))
  return <div className="agent-code-block">
    <div className="agent-code-toolbar">
      <span>{language ? String(language).slice('language-'.length) : t('代码', 'Code')}</span>
      <button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        <ChevronRight size={13} aria-hidden="true" />
        {expanded ? t('收起', 'Collapse') : t('展开', 'Expand')}
      </button>
      <CopyText label={t('复制代码', 'Copy code')} getText={() => (pre.current?.textContent ?? '').replace(/\n$/, '')} />
    </div>
    <pre ref={pre} hidden={!expanded}>{children}</pre>
  </div>
}

const components: Components = {
  pre: CodeBlock,
  table: ({ children }) => <div className="agent-table-scroll"><table>{children}</table></div>,
  a: ({ href, children, title }) => href && mediaKind(href) ? <MediaBlock src={href} alt={title || (typeof children === 'string' ? children : undefined)} /> : href
    ? <PreviewLink href={href} title={title}>{children}</PreviewLink>
    : <span>{children}</span>,
  // Markdown images always render as images, whatever the file name looks like.
  img: ({ src, alt }) => typeof src === 'string' && src
    ? <MediaBlock src={src} alt={alt} as="image" />
    : <span>{alt}</span>,
}
function markdownUrl(url: string, key: string) {
  if ((key === 'src' || mediaKind(url)) && safeMediaSource(url)) return url
  if (key === 'href') {
    if (/^file:\/\/|^[a-z]:(?:[\\/]|%5c)/i.test(url)) return url
    // A line number on a bare filename otherwise looks like a URL scheme to Markdown.
    if (/^[^:/?#]+\.[^:/?#]+:\d+(?::\d+)?$/.test(url)) return './' + url
  }
  return defaultUrlTransform(url)
}

const plugins = [remarkGfm]

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

const MarkdownBody = memo(function MarkdownBody({ text }: { text: string; language: string }) {
  return <Markdown urlTransform={markdownUrl} remarkPlugins={plugins} components={components}>{text}</Markdown>
})

export function AgentMarkdown({ text, streaming = false }: { text: string; streaming?: boolean }) {
  const [visible, setVisible] = useState(text)
  const painted = useRef(text)
  useLayoutEffect(() => {
    const start = painted.current
    if (start === text) return
    function show(value: string) {
      painted.current = value
      setVisible(value)
    }
    // Large Markdown blocks can cost more than a frame to parse. Render those once per update.
    if (!streaming || text.length > 16384 || !text.startsWith(start) || document.hidden ||
        window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      show(text)
      return
    }
    const ends = Array.from(graphemes.segment(text.slice(start.length)), item => start.length + item.index + item.segment.length)
    const duration = Math.min(300, ends.length * 22)
    const began = performance.now()
    let lastPaint = -Infinity
    let frame: number
    function reveal(now: number) {
      const elapsed = Math.max(0, now - began)
      if (elapsed >= duration || document.hidden) { show(text); return }
      if (now - lastPaint >= 30) {
        const count = Math.max(1, Math.ceil(ends.length * elapsed / duration))
        show(text.slice(0, ends[count - 1]))
        lastPaint = now
      }
      frame = requestAnimationFrame(reveal)
    }
    frame = requestAnimationFrame(reveal)
    return () => cancelAnimationFrame(frame)
  }, [text, streaming])
  const displayed = streaming ? visible : text
  if (!displayed.trim()) return null
  return <div className="agent-markdown" aria-busy={streaming || undefined}>
    <MarkdownBody language={getLanguage()} text={displayed} />
  </div>
}
