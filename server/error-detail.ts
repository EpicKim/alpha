import { stripVTControlCharacters } from 'node:util'
import type { ToolResultMessage } from '@earendil-works/pi-ai/compat'

function cleanDetail(text: string, keys: Iterable<string> = []) {
  let clean = stripVTControlCharacters(text).replace(/\r\n?/g, '\n')
    .replace(/[\p{Cf}\x00-\x08\x0b-\x1f\x7f]/gu, '')
  for (const key of keys) if (key) clean = clean.replaceAll(key, '[已隐藏凭据]')
  clean = clean.replace(/\b(Bearer|Basic)\s+[^\s"',;]+/gi, '$1 [已隐藏凭据]')
    .replace(/(\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|password)\b["']?\s*[:=]\s*["']?)[^"'\s&,}]+/gi, '$1[已隐藏凭据]')
  return clean
}

function clipPreview(clean: string) {
  return clean.length <= 8192 ? clean : clean.slice(0, 1024) + '\n… 已省略中间输出 …\n' + clean.slice(-7168)
}

export function errorDetail(text: string, keys?: Iterable<string>) {
  return clipPreview(cleanDetail(text, keys).trim())
}

export function toolArgumentPreview(args: unknown, keys: ReadonlySet<string>) {
  const json = JSON.stringify(args ?? {}, (key, value) => {
    if (/(?:password|secret|token|api[_-]?key|authorization|cookie)$/i.test(key)) return '[已隐藏凭据]'
    return typeof value === 'string' ? cleanDetail(value, keys) : value
  }, 2)
  return clipPreview(json)
}

export function toolContentPreview(content: ToolResultMessage['content'] | undefined, keys?: Iterable<string>) {
  const text = content?.map(block => block.type === 'text' ? block.text : `[${block.mimeType}]`).join('\n') ?? ''
  return clipPreview(cleanDetail(text, keys)) || undefined
}
