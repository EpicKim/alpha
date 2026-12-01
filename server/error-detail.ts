import { stripVTControlCharacters } from 'node:util'
import type { ToolResultMessage } from '@mariozechner/pi-ai'

export function errorDetail(text: string, keys: Iterable<string> = []) {
  let clean = stripVTControlCharacters(text).replace(/\r\n?/g, '\n')
    .replace(/[\p{Cf}\x00-\x08\x0b-\x1f\x7f]/gu, '').trim()
  for (const key of keys) if (key) clean = clean.replaceAll(key, '[已隐藏凭据]')
  clean = clean.replace(/\b(Bearer|Basic)\s+[^\s"',;]+/gi, '$1 [已隐藏凭据]')
    .replace(/(\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|password)\b["']?\s*[:=]\s*["']?)[^"'\s&,}]+/gi, '$1[已隐藏凭据]')
  return clean.length <= 8192 ? clean : clean.slice(0, 1024) + '\n… 已省略中间输出 …\n' + clean.slice(-7168)
}

export function toolErrorDetail(content: ToolResultMessage['content'] | undefined, keys?: Iterable<string>) {
  const text = content?.filter(block => block.type === 'text').map(block => block.text).join('\n') ?? ''
  return errorDetail(text, keys) || undefined
}
