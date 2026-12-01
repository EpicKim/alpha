import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { dataDirectory } from './paths.js'

export function disabledSettings(prefix: string): Set<string> {
  const path = join(dataDirectory(), 'workflows.sqlite')
  if (!existsSync(path)) return new Set()
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    const rows = db.prepare('SELECT key FROM settings WHERE key GLOB ?').all(prefix + '*')
    return new Set(rows.map(row => String(row.key).slice(prefix.length)))
  } finally { db.close() }
}

export function setSettingEnabled(prefix: string, id: string, enabled: boolean) {
  const db = new DatabaseSync(join(dataDirectory(), 'workflows.sqlite'))
  try {
    db.exec('PRAGMA busy_timeout = 5000')
    const sql = enabled ? 'DELETE FROM settings WHERE key = ?' : 'INSERT OR IGNORE INTO settings (key) VALUES (?)'
    db.prepare(sql).run(prefix + id)
  } finally { db.close() }
}
