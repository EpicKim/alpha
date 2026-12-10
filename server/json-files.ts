import { lstatSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { atomicWrite, checkedDirectory } from './workflow-files'

// The caller holds the store write transaction. Publish staged files together with
// the other changes, restoring their original contents if publication fails.
export class JsonFiles {
  private changes = new Map<string, { before?: string; after?: string }>()

  private text(path: string) {
    if (!checkedDirectory(dirname(path))) return
    const stat = lstatSync(path, { throwIfNoEntry: false })
    if (!stat) return
    if (!stat.isFile()) throw new Error(`配置必须是普通文件：${path}`)
    return readFileSync(path, 'utf8')
  }

  read<T>(path: string): T | undefined {
    const entry = this.changes.get(path)
    const raw = entry ? entry.after : this.text(path)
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
    const previous = this.changes.get(path)
    const before = previous ? previous.before : this.text(path)
    const after = value === undefined ? undefined : JSON.stringify(value, null, 2) + '\n'
    if (after === before) this.changes.delete(path)
    else this.changes.set(path, { before, after })
  }

  commit(finish: () => void) {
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
      throw error
    }
  }

  clear() { this.changes.clear() }
}
