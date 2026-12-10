import { join } from 'node:path'
import { JsonFiles } from './json-files.js'
import { dataDirectory } from './paths.js'
import { tryFileLock } from './file-lock.js'

export function settingsPath(directory: string) { return join(directory, 'alpha-settings.json') }
export function readSettings(files: JsonFiles, directory: string) {
  const flags = files.read<string[]>(settingsPath(directory))
  if (flags === undefined) return new Set<string>()
  if (!Array.isArray(flags) || !flags.every(flag => typeof flag === 'string')) throw new Error('alpha-settings.json 格式无效。')
  return new Set(flags)
}
export function lockSettings(directory: string) {
  const release = tryFileLock(join(directory, 'settings.lock'))
  if (!release) throw new Error('其他进程正在修改设置，请重试。')
  return release
}
export function disabledSettings(prefix: string): Set<string> {
  const flags = readSettings(new JsonFiles(), dataDirectory())
  return new Set([...flags].filter(key => key.startsWith(prefix)).map(key => key.slice(prefix.length)))
}
export function setSettingEnabled(prefix: string, id: string, enabled: boolean) {
  const directory = dataDirectory(), files = new JsonFiles()
  const release = lockSettings(directory)
  try {
    const flags = readSettings(files, directory)
    if (enabled) flags.delete(prefix + id)
    else flags.add(prefix + id)
    files.stage(settingsPath(directory), [...flags].sort())
    files.commit(() => {})
  } finally { release() }
}
