import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { JsonFiles } from './json-files'

export type StateFile = 'manager-preferences' | 'client-preferences' | 'access-grants' | 'a2a-submissions' | 'a2a-replies'

export class LocalState {
  constructor(readonly directory: string, readonly files: JsonFiles) {}

  entries<T>(name: StateFile): Record<string, T> {
    const path = join(this.directory, name + '.json')
    const data = this.files.read<Record<string, T>>(path)
    if (data !== undefined && (!data || typeof data !== 'object' || Array.isArray(data))) throw new Error(`配置文件无效：${path}`)
    return Object.assign(Object.create(null), data)
  }

  set(name: StateFile, key: string, value?: unknown) {
    const entries = this.entries(name)
    if (value === undefined) delete entries[key]
    else entries[key] = value
    this.files.stage(join(this.directory, name + '.json'), entries)
  }

  import(name: StateFile, key: string, value: unknown) {
    const entries = this.entries(name)
    if (Object.hasOwn(entries, key) && !isDeepStrictEqual(entries[key], value)) throw new Error(`配置迁移冲突：${name}/${key}`)
    this.set(name, key, value)
  }
}
