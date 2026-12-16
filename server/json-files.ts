import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { lstatSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'
import { validScriptName } from './schedule-scripts'
import { atomicWrite, checkedDirectory } from './workflow-files'

type UndoEntry = { file: string; before?: string; afterHash: string | null }
const localFile = /^(?:(?:alpha-settings|manager-preferences|client-preferences|access-grants|a2a-submissions|a2a-replies|project-workflow-references)|(?:schedules|workflow-sessions)\/[a-zA-Z0-9_-]{1,128})\.json$/
function validFile(file: string) {
  const script = /^schedules\/[a-zA-Z0-9_-]{1,128}\/([^/]+)$/.exec(file)
  return localFile.test(file) || (script && validScriptName(script[1]))
}
function hash(text?: string) { return text === undefined ? null : createHash('sha256').update(text).digest('hex') }

// The caller holds the store write transaction. Publish staged files together with
// the other changes, restoring their original contents if publication fails.
export class JsonFiles {
  private changes = new Map<string, { before?: string; after?: string }>()

  private text(path: string) {
    const folder = dirname(path)
    if (dirname(folder).endsWith(sep + 'schedules') && !checkedDirectory(dirname(folder))) return
    if (!checkedDirectory(folder)) return
    const stat = lstatSync(path, { throwIfNoEntry: false })
    if (!stat) return
    if (!stat.isFile()) throw new Error(`配置必须是普通文件：${path}`)
    try { return readFileSync(path, 'utf8') } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }

  readText(path: string) {
    const entry = this.changes.get(path)
    return entry ? entry.after : this.text(path)
  }

  read<T>(path: string): T | undefined {
    const raw = this.readText(path)
    return raw === undefined ? undefined : JSON.parse(raw)
  }

  paths(directory: string) {
    const paths = new Set(checkedDirectory(directory) ? readdirSync(directory).filter(name => name.endsWith('.json')).map(name => join(directory, name)) : [])
    for (const [path, { after }] of this.changes) {
      if (dirname(path) === directory) after === undefined ? paths.delete(path) : paths.add(path)
    }
    return [...paths].sort()
  }

  stage(path: string, value?: unknown) {
    this.stageText(path, value === undefined ? undefined : JSON.stringify(value, null, 2) + '\n')
  }

  stageText(path: string, after?: string) {
    const previous = this.changes.get(path)
    const before = previous ? previous.before : this.text(path)
    if (after === before) this.changes.delete(path)
    else this.changes.set(path, { before, after })
  }

  commit(finish: () => void, rolledBack?: () => void) {
    const undo: (() => void)[] = []
    try {
      for (const [path, { before, after }] of this.changes) {
        if (this.text(path) !== before) throw new Error(`配置已被修改：${path}`)
        mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
        if (after === undefined) rmSync(path)
        else atomicWrite(path, after)
        undo.push(() => before === undefined ? rmSync(path) : atomicWrite(path, before))
      }
      finish()
    } catch (error) {
      for (const restore of undo.reverse()) restore()
      rolledBack?.()
      throw error
    }
  }

  // The SQLite header changes in the same transaction as the chats. After a process exits,
  // it tells the next writer whether to undo the JSON publication or keep it.
  commitWithDatabase(directory: string, db: DatabaseSync, finish: () => void) {
    if (!this.changes.size) return finish()
    const version = (Number(db.prepare('PRAGMA user_version').get()!.user_version) % 0x7ffffffe) + 1
    const entries: UndoEntry[] = []
    for (const [path, { before, after }] of this.changes) {
      const file = relative(directory, path).split(sep).join('/')
      if (!validFile(file)) throw new Error(`无效的数据文件：${path}`)
      if (this.text(path) !== before) throw new Error(`配置已被修改：${path}`)
      entries.push({ file, before, afterHash: hash(after) })
    }
    const folder = join(directory, 'file-transactions')
    mkdirSync(folder, { recursive: true, mode: 0o700 })
    if (!checkedDirectory(folder)) throw new Error(`无法访问事务目录：${folder}`)
    const journal = join(folder, randomUUID() + '.json')
    atomicWrite(journal, JSON.stringify({ version, entries }))
    db.exec(`PRAGMA user_version = ${version}`)
    this.commit(finish, () => rmSync(journal, { force: true }))
    // A peer may already have recovered this committed journal. Each writer cleans only its own.
    try { rmSync(journal, { force: true }) } catch { /* Retry under the next write transaction. */ }
  }

  recover(directory: string, db: DatabaseSync, lockSettings: () => void) {
    const folder = join(directory, 'file-transactions')
    if (!checkedDirectory(folder)) return
    for (const name of readdirSync(folder).filter(name => name.endsWith('.json'))) {
      const journal = join(folder, name)
      const raw = this.text(journal)
      if (raw === undefined) continue // The preceding writer finished cleanup after COMMIT.
      const { version, entries } = JSON.parse(raw) as { version: number; entries: UndoEntry[] }
      if (!Number.isSafeInteger(version) || version <= 0 || !Array.isArray(entries)) throw new Error(`无效的事务日志：${journal}`)
      if (version !== db.prepare('PRAGMA user_version').get()!.user_version) {
        if (entries.some(entry => entry.file === 'alpha-settings.json')) lockSettings()
        for (const { file, before, afterHash } of entries) {
          if (!validFile(file) || (before !== undefined && typeof before !== 'string')) throw new Error(`无效的事务日志：${journal}`)
          const path = join(directory, file), current = this.text(path)
          if (current === before) continue
          if (hash(current) !== afterHash) throw new Error(`事务恢复时发现外部修改：${path}`)
          if (before === undefined) rmSync(path, { force: true })
          else atomicWrite(path, before)
        }
      }
      rmSync(journal, { force: true })
    }
  }

  changed(path: string) { return this.changes.has(path) }

  clear() { this.changes.clear() }
}
