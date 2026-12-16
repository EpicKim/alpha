import { scriptReference, scriptType, type ScheduleScript } from '../shared/schedule'

const reference = /\{\{script:([^{}]+)\}\}/g
const filenameChar = /[\p{L}\p{N}_.-]/u

export function displayPrompt(prompt: string) {
  return prompt.replace(reference, '@$1')
}

export function encodeMentions(text: string, scripts: ScheduleScript[]) {
  if (!scripts.length) return text
  const names = scripts.map(({ name }) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).sort((a, b) => b.length - a.length)
  // Leave email addresses, longer filenames and unrelated @mentions alone.
  const mention = new RegExp(`(?<![\\w.+-])@(${names.join('|')})(?![\\p{L}\\p{N}_-]|\\.+[\\p{L}\\p{N}_-])`, 'gu')
  return text.replace(mention, (_, name) => scriptReference(name))
}

// An @name in the editor can be literal text or a stored reference. Keep the
// original spelling on either side of the edit, even when two names overlap.
export function editPrompt(prompt: string, text: string, caret: number, scripts: ScheduleScript[]) {
  const previous = displayPrompt(prompt)
  if (previous === text) return prompt
  let start = 0
  while (start < caret && previous[start] === text[start]) start++
  let end = text.length
  const delta = previous.length - text.length
  while (end > caret && end + delta > start && previous[end - 1 + delta] === text[end - 1]) end--

  // Include the rest of a filename when typing or deleting part of a mention.
  if (filenameChar.test(text.slice(start, start + 1)) || filenameChar.test(previous.slice(start, start + 1))) {
    const prefix = /(?<![\w.+-])@[\p{L}\p{N}_.-]*$/u.exec(text.slice(0, start))
    if (prefix) start = prefix.index
  }
  if (/@[\p{L}\p{N}_.-]*$/u.test(text.slice(start, end))) end += /^[\p{L}\p{N}_.-]*/u.exec(text.slice(end))![0].length

  let extra = 0, rawStart = start, rawEnd = end + delta
  for (const match of prompt.matchAll(reference)) {
    const left = match.index - extra
    const right = left + 1 + match[1].length
    if (left >= end + delta) break
    extra += match[0].length - 1 - match[1].length
    if (right <= start) rawStart = start + extra
    else {
      if (left < start) { start = left; rawStart = match.index }
      if (right > end + delta) end = right - delta
    }
    rawEnd = end + delta + extra
  }
  // Retain the left boundary for the email check when pasting e.g. @run.js.
  const context = /[\w.+-]/.test(text.charAt(start - 1)) ? text[start - 1] : ''
  const replacement = encodeMentions(context + text.slice(start, end), scripts).slice(context.length)
  return prompt.slice(0, rawStart) + replacement + prompt.slice(rawEnd)
}

export function completeMention(value: string, start: number, caret: number, name: string) {
  const prefix = value.slice(0, start)
  const suffix = value.slice(caret)
  const type = scriptType(name)
  const emptyLine = /(?:^|\n)[ \t]*$/.test(prefix) && /^[ \t]*(?:\r?\n|$)/.test(suffix)
  const mention = type && emptyLine ? `${type.command} "@${name}"` : '@' + name + (/^\.*[\p{L}\p{N}_-]/u.test(suffix) ? ' ' : '')
  return { text: prefix + mention + suffix, caret: prefix.length + mention.length }
}

export function renameScript(prompt: string, before: string, after: string) {
  const from = scriptReference(before)
  const to = scriptReference(after)
  const previous = scriptType(before), next = scriptType(after)
  if (previous && next && previous.command !== next.command) {
    // Match only a direct command at line start. Preserve its quoting and any arguments.
    const command = /^([ \t]*)(\w+)([ \t]+)(["']?)(\{\{script:[^{}\r\n]+\}\})\4(?=[ \t]|$)/gm
    prompt = prompt.replace(command, (match, indent, runner, gap, quote, ref) =>
      runner === previous.command && ref === from ? indent + next.command + gap + quote + to + quote : match)
  }
  return prompt.replaceAll(from, to)
}

export function mentionOptions(value: string, caret: number | null, scripts: ScheduleScript[]) {
  if (caret === null) return
  const match = /(?<![\w.+-])@([\p{L}\p{N}_.-]*)$/u.exec(value.slice(0, caret))
  if (!match) return
  const query = match[1].toLowerCase()
  const matches = scripts.filter(({ name }) => name.toLowerCase().includes(query))
  // Editing in the middle of a complete mention must not append a second filename.
  if (!matches.length || matches.some(({ name }) => name.length >= query.length && value.startsWith(name, match.index + 1))) return
  return { start: match.index, matches }
}
