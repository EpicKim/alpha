import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { lockSync } from 'proper-lockfile'
import type { Workflow } from '../shared/types'
import { HttpError } from './http'

function checkedFile(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (stat && !stat.isFile()) throw new HttpError(409, '工作流配置必须是普通文件。')
  return !!stat
}

export function storedWorkflow(value: Workflow): Workflow {
  if (!value || typeof value.id !== 'string' || typeof value.name !== 'string' || !Array.isArray(value.subagents) || !Array.isArray(value.edges))
    throw new HttpError(409, '工作流配置无效。')
  return value
}

export function checkedDirectory(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (stat && !stat.isDirectory()) throw new HttpError(409, '工作流目录无效。')
  return !!stat
}

type Entry = { filename: string; workflow: Workflow; raw: string }

function entries(directory: string): Map<string, Entry> {
  const found = new Map<string, Entry>()
  if (!checkedDirectory(directory)) return found
  const names = new Set<string>()
  for (const filename of readdirSync(directory).filter(name => name.toLowerCase().endsWith('.json')).sort()) {
    const path = join(directory, filename)
    checkedFile(path)
    const raw = readFileSync(path, 'utf8')
    const workflow = storedWorkflow(JSON.parse(raw))
    // The containing checkout supplies the scope of a definition on disk.
    delete workflow.workspacePath
    const key = filename.normalize('NFC').toLowerCase()
    if (found.has(workflow.id) || names.has(key)) throw new HttpError(409, '工作流目录中存在重复 ID 或文件名。')
    names.add(key)
    found.set(workflow.id, { filename, workflow, raw })
  }
  return found
}

export function readWorkflows(directory: string): Workflow[] {
  return Array.from(entries(directory).values(), entry => entry.workflow)
}

function basename(name: string) {
  let safe = name.normalize('NFC').replace(/[<>:"/\\|?*\u0000-\u001f\u007f]/g, '_').trim()
  // Leave space for a disambiguating suffix and respect byte limits on Unix.
  let result = ''
  for (const char of safe) {
    if (Buffer.byteLength(result + char) > 180) break
    result += char
  }
  safe = result.replace(/[. ]+$/g, '').replace(/^\.+/g, '_') || 'workflow'
  return /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(safe) ? '_' + safe : safe
}

function filenames(previous: Map<string, Entry>, next: Workflow[]) {
  const names = new Map<string, string>()
  const occupied = new Set<string>()
  function reserve(id: string, name: string) {
    names.set(id, name)
    occupied.add(name.normalize('NFC').toLowerCase())
  }
  for (const item of next) {
    const old = previous.get(item.id)
    if (old && old.workflow.name === item.name) reserve(item.id, old.filename)
  }
  for (const item of next) {
    if (names.has(item.id)) continue
    const base = basename(item.name)
    let name = base + '.json'
    const suffix = createHash('sha256').update(item.id).digest('hex').slice(0, 8)
    for (let n = 1; occupied.has(name.toLowerCase()); n++)
      name = base + '-' + suffix + (n > 1 ? '-' + n : '') + '.json'
    reserve(item.id, name)
  }
  return names
}

function objectText(workflow: Workflow) {
  return JSON.stringify(workflow, null, 2) + '\n'
}

export function atomicWrite(path: string, content: string) {
  const temp = join(dirname(path), '.' + randomUUID() + '.tmp')
  try {
    writeFileSync(temp, content, { flag: 'wx', mode: 0o600, flush: true })
    renameSync(temp, path)
  } finally {
    rmSync(temp, { force: true })
  }
}

function lockWorkflows(path: string) {
  try {
    return lockSync(path, { realpath: false })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ELOCKED')
      throw new HttpError(409, '其他窗口正在保存工作流，请重试。')
    throw error
  }
}

type Change = { previous: Map<string, Entry>; next: Workflow[]; release: () => void }

export class WorkflowFiles {
  private readonly changes = new Map<string, Change>()

  hasChanges(directory: string) {
    return this.changes.has(directory)
  }

  read(directory: string) {
    return this.changes.get(directory)?.next ?? readWorkflows(directory)
  }

  edit(directory: string, change: (items: Workflow[]) => Workflow[]) {
    let pending = this.changes.get(directory)
    if (!pending) {
      const release = lockWorkflows(directory)
      try {
        const previous = entries(directory)
        pending = { previous, next: Array.from(previous.values(), entry => entry.workflow), release }
        this.changes.set(directory, pending)
      } catch (error) {
        release()
        throw error
      }
    }
    pending.next = change(pending.next)
  }

  commit(commitDatabase?: () => void) {
    const undo: (() => void)[] = []
    try {
      for (const [directory, { previous, next }] of this.changes) {
        const names = filenames(previous, next)
        if (!checkedDirectory(directory)) {
          // Publish all files from this transaction together.
          const temp = mkdtempSync(directory + '.tmp-')
          try {
            for (const item of next) atomicWrite(join(temp, names.get(item.id)!), objectText(item))
            renameSync(temp, directory)
          } finally {
            rmSync(temp, { recursive: true, force: true })
          }
          undo.push(() => rmSync(directory, { recursive: true }))
        } else {
          // A rename first moves the intact object, then atomically replaces its contents.
          // Park only obstructing source names when a batch swaps or reuses names.
          const targets = new Map(Array.from(names, ([id, name]) => [name.normalize('NFC').toLowerCase(), id]))
          const sources = new Map<string, string>()
          for (const [id, old] of previous) {
            const path = join(directory, old.filename)
            if (!names.has(id)) {
              unlinkSync(path)
              undo.push(() => atomicWrite(path, old.raw))
              continue
            }
            const occupant = targets.get(old.filename.normalize('NFC').toLowerCase())
            if (occupant && occupant !== id) {
              const parked = join(directory, '.' + randomUUID() + '.tmp')
              renameSync(path, parked)
              undo.push(() => renameSync(parked, path))
              sources.set(id, parked)
            } else sources.set(id, path)
          }
          for (const item of next) {
            const name = names.get(item.id)!
            const path = join(directory, name)
            const old = previous.get(item.id)
            if (old && old.filename !== name) {
              const source = sources.get(item.id)!
              renameSync(source, path)
              undo.push(() => renameSync(path, source))
            }
            if (old && JSON.stringify(old.workflow) === JSON.stringify(item)) continue
            atomicWrite(path, objectText(item))
            undo.push(() => old ? atomicWrite(path, old.raw) : unlinkSync(path))
          }
        }
      }
      commitDatabase?.()
    } catch (error) {
      for (const restore of undo.reverse()) restore()
      throw error
    }
  }

  release() {
    for (const pending of this.changes.values()) pending.release()
    this.changes.clear()
  }
}
