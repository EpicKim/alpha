import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { mkdir, open, rename, rm, writeFile } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { memoryLimit, type MemorySettings } from '../shared/memory-settings.js'
import { HttpError } from './http.js'
import { dataDirectory } from './paths.js'

export { memoryLimit }
const entrySeparator = '\n§\n'
const separatorPattern = /\r?\n§\r?\n/g

export interface MemoryChange {
  action: 'add' | 'replace' | 'remove'
  content?: string
  old_text?: string
}

export class MemoryError extends HttpError {
  constructor(readonly statusCode: number, message: string, readonly currentContent?: string) {
    super(statusCode, currentContent === undefined ? message : message + latest(currentContent))
  }
}

function snapshot(path: string, content: string): MemorySettings {
  return { content, path, version: createHash('sha256').update(content).digest('hex') }
}

async function readText(path: string): Promise<string | undefined> {
  let file
  try { file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  try {
    const name = basename(path)
    if (!(await file.stat()).isFile()) throw new MemoryError(500, `${name} 必须是普通文本文件。`)
    const bytes = await file.readFile()
    try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes) }
    catch { throw new MemoryError(400, `请将 ${name} 保存为 UTF-8 文本文件后重试。`) }
  } finally { await file.close() }
}

async function writeText(path: string, content: string) {
  const temp = `${path}.${randomUUID()}.tmp`
  try {
    await writeFile(temp, content, { flag: 'wx', mode: 0o600 })
    await rename(temp, path)
  } finally { await rm(temp, { force: true }) }
}

// SQLite serializes updates across processes.
// Markdown remains the source of truth, including edits made outside the application.
async function acquire(db: DatabaseSync) {
  const deadline = Date.now() + 5000
  for (;;) {
    try { db.exec('BEGIN EXCLUSIVE'); return }
    catch (error) {
      if ((error as { errcode?: number }).errcode !== 5) throw error
      if (Date.now() >= deadline) throw new MemoryError(503, '记忆正在被其他进程更新，请稍后重试。')
      await delay(20)
    }
  }
}

const pending = new Map<string, Promise<MemorySettings>>()
async function transact(directory: string, update?: (current: MemorySettings) => string) {
  const path = resolve(directory, 'MEMORY.md')
  const work = async () => {
    try {
      await mkdir(directory, { recursive: true, mode: 0o700 })
      const db = new DatabaseSync(join(directory, 'memory-state.sqlite'))
      try {
        await acquire(db)
        const existing = await readText(path)
        const current = snapshot(path, existing ?? '')
        const next = update ? update(current) : current.content
        if (existing !== next) await writeText(path, next)
        db.exec('COMMIT')
        return next === current.content ? current : snapshot(path, next)
      } finally { db.close() }
    } catch (error) {
      if (error instanceof MemoryError) throw error
      const code = (error as NodeJS.ErrnoException).code
      throw new MemoryError(500, `无法访问 MEMORY.md（${code ?? '文件错误'}），请检查数据目录。`)
    }
  }
  const task = (pending.get(path) ?? Promise.resolve()).then(work, work)
  pending.set(path, task)
  try { return await task }
  finally { if (pending.get(path) === task) pending.delete(path) }
}

export async function readMemory(directory = dataDirectory()): Promise<MemorySettings> {
  return transact(directory)
}

function checkText(value: unknown, field: string): asserts value is string {
  if (typeof value !== 'string' || /[\uD800-\uDFFF]/u.test(value))
    throw new MemoryError(400, `${field} 须为有效的 Unicode 文本。`)
}

function textSize(text: string) {
  let size = 0
  for (const _character of text) size++
  return size
}

function latest(content: string) {
  return `当前记忆条目（${textSize(content)}/${memoryLimit} 个字符）：\n${content || '（空）'}`
}

function checkCapacity(content: string, previous: string) {
  const size = textSize(content)
  if (size > memoryLimit) {
    const before = textSize(previous)
    if (size >= before) throw new MemoryError(400, `修改后共 ${size} 个字符，请精简后重试。`, previous)
  }
  return content
}

export async function saveMemory(content: unknown, version: unknown, directory = dataDirectory()): Promise<MemorySettings> {
  checkText(content, 'content')
  if (typeof version !== 'string' || !version) throw new MemoryError(400, '保存记忆需要读取时的版本。')
  return transact(directory, current => {
    if (current.version !== version) throw new MemoryError(409, '记忆已修改，请重新读取版本并合并后再保存。', current.content)
    return checkCapacity(content, current.content)
  })
}

function entryRanges(source: string) {
  const entries = []
  let start = 0
  for (const match of source.matchAll(separatorPattern)) {
    entries.push({ start, end: match.index })
    start = match.index + match[0].length
  }
  entries.push({ start, end: source.length })
  return entries
}

export async function updateMemory(change: MemoryChange, directory = dataDirectory(), knownContent?: string): Promise<MemorySettings> {
  if (!change || !['add', 'replace', 'remove'].includes(change.action))
    throw new MemoryError(400, 'action 须为 add、replace 或 remove。')
  const { action, content, old_text } = change
  if (action !== 'remove') {
    checkText(content, 'content')
    if (!content.trim()) throw new MemoryError(400, 'content 不能为空。')
    if (/(?:^|\n)§\r?(?:\n|$)/.test(content)) throw new MemoryError(400, 'content 只能包含一个条目，请移除单独成行的 §。')
  }
  if (action !== 'add') {
    checkText(old_text, 'old_text')
    if (!old_text.trim()) throw new MemoryError(400, 'old_text 不能为空。')
  }
  return transact(directory, current => {
    const source = current.content
    const entries = entryRanges(source)
    if (action === 'add') {
      // Retrying an add after a lost response must not create two indistinguishable entries.
      if (entries.some(({ start, end }) => source.slice(start, end) === content)) return source
      return checkCapacity(source ? source + entrySeparator + content : content!, source)
    }
    const matches = entries.filter(({ start, end }) => source.slice(start, end).includes(old_text!))
    if (!matches.length) throw new MemoryError(409, '未找到 old_text，请从当前条目中选取区分大小写的原文重试。', source)
    if (matches.length > 1) throw new MemoryError(409, `old_text 匹配 ${matches.length} 个条目，请提供能唯一标识条目的原文。`, source)
    let { start, end } = matches[0]
    // old_text identifies the entry, but replace/remove operate on its entire contents.
    if (knownContent !== undefined && knownContent !== source) {
      const knownMatches = knownContent.split(separatorPattern).filter(entry => entry.includes(old_text!))
      if (knownMatches.length !== 1 || knownMatches[0] !== source.slice(start, end))
        throw new MemoryError(409, '记忆条目已变更，请核对当前内容后重试。', source)
    }
    if (action === 'remove') {
      const index = entries.indexOf(matches[0])
      if (index + 1 < entries.length) end = entries[index + 1].start
      else if (index > 0) start = entries[index - 1].end
    }
    return checkCapacity(source.slice(0, start) + (action === 'remove' ? '' : content!) + source.slice(end), source)
  })
}
