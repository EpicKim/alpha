import { Fragment, useLayoutEffect, useMemo, useRef, type ReactNode } from 'react'
import { common, createLowlight } from 'lowlight'
import powershell from 'highlight.js/lib/languages/powershell'
import type { ElementContent, RootContent } from 'hast'

const shellShebang = /^#![ \t]*(?:\/\S*\/)?(?:env[ \t]+(?:-S[ \t]+)?)?(?:bash|sh|zsh)(?:\s|$)/
const syntax = createLowlight(common)
// The grammar's `ps` alias conflicts with the PostScript file extension.
syntax.register('powershell', hljs => ({ ...powershell(hljs), aliases: ['ps1', 'pwsh'] }))
syntax.registerAlias({ javascript: ['cjs', 'mjs'], typescript: ['cts', 'mts'], xml: ['vue', 'svelte'], bash: ['zsh'] })

function codeLines(text: string, name: string): ReactNode[][] | undefined {
  if (text.length > 200_000) return
  const language = !name.includes('.') && shellShebang.test(text) ? 'bash' : name.toLowerCase().split('.').pop()!
  if (!syntax.registered(language) || ['txt', 'text', 'plaintext'].includes(language)) return
  const lines: ReactNode[][] = [[]]
  function visit(node: RootContent | ElementContent, classes: string) {
    if (node.type === 'element') {
      const own = node.properties.className
      const nested = Array.isArray(own) ? `${classes} ${own.join(' ')}`.trim() : classes
      for (const child of node.children) visit(child, nested)
    } else if (node.type === 'text') {
      node.value.split('\n').forEach((part, index) => {
        if (index) lines.push([])
        const line = lines[lines.length - 1]
        if (part) line.push(classes ? <span key={line.length} className={classes}>{part}</span> : part)
      })
    }
  }
  try {
    for (const node of syntax.highlight(language, text).children) visit(node, '')
  } catch {
    // Keep the source readable if a grammar cannot parse this input.
    return undefined
  }
  return lines
}

export default function PreviewCode({ text, name, targetIndex }: { text: string; name: string; targetIndex: number }) {
  const target = useRef<HTMLElement>(null)
  const highlighted = useMemo(() => codeLines(text, name), [text, name])
  useLayoutEffect(() => { target.current?.scrollIntoView({ block: 'center' }) }, [text, targetIndex])
  const lines = highlighted ?? (targetIndex >= 0 ? text.split('\n') : undefined)
  return <pre className="file-preview-text" data-wrap={/\.txt$/i.test(name)} tabIndex={0}>{lines ? lines.map((line, index) =>
    <Fragment key={index}>{index > 0 && '\n'}{index === targetIndex ? <mark ref={target}>{line.length ? line : ' '}</mark> : line}</Fragment>) : text}</pre>
}
