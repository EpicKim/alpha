import { join } from 'node:path'
import type { ScheduleScript } from '../shared/schedule'
import { HttpError } from './http'

const scriptName = /^[\p{L}\p{N}_-][\p{L}\p{N}_.-]{0,99}$/u
const reserved = /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i
export function validScriptName(name: unknown): name is string {
  return typeof name === 'string' && scriptName.test(name) && !name.endsWith('.') && !reserved.test(name) && Buffer.byteLength(name) <= 240
}

export function scriptNames(value: unknown) {
  if (!Array.isArray(value) || value.length > 16) throw new HttpError(400, '每个任务最多添加 16 个脚本。')
  const seen = new Set<string>()
  return value.map(name => {
    if (!validScriptName(name)) throw new HttpError(400, '脚本文件名仅支持字母、数字、中文、下划线、短横线和点。')
    const key = name.normalize().toLowerCase()
    if (seen.has(key)) throw new HttpError(400, `脚本文件名重复：${name}`)
    seen.add(key)
    return name
  })
}

export function scheduleScripts(value: unknown): ScheduleScript[] {
  if (!Array.isArray(value)) throw new HttpError(400, '脚本列表无效。')
  const names = scriptNames(value.map(item => item?.name))
  let bytes = 0
  return names.map((name, index) => {
    const content = value[index].content
    if (typeof content !== 'string' || !content.trim() || content.includes('\0')) throw new HttpError(400, `请填写脚本内容：${name}`)
    bytes += Buffer.byteLength(content)
    if (bytes > 1024 * 1024) throw new HttpError(400, '任务脚本总大小不能超过 1 MB。')
    return { name, content }
  })
}

export function resolveScriptReferences(prompt: string, directory: string, scripts: ScheduleScript[]) {
  return prompt.replace(/\{\{script:([^{}]*)\}\}/g, (_, name) => {
    if (!scripts.some(script => script.name === name)) throw new HttpError(400, `任务引用的脚本不存在：${name}`)
    return join(directory, name)
  })
}
