import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { workspaceKey } from '../shared/workspace'
import type { ManagerChat } from '../shared/manager'
import { HttpError } from './http'
import { resolveWorkspacePath } from './paths'

export function projectDirectoryName(value: unknown) {
  const name = typeof value === 'string' ? value.trim() : ''
  if (!name || name.length > 80 || name.startsWith('.') || /[<>:"/\\|?*\x00-\x1f]|[. ]$/.test(name) ||
      /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(name)) {
    throw new HttpError(400, '请使用简短、贴切的项目文件夹名称，不要包含路径或特殊字符。')
  }
  return name
}

export function createProjectDirectory(root: string, name: string, reservedPaths: readonly string[] = [], allowSuffix = true) {
  name = projectDirectoryName(name)
  const parent = resolveWorkspacePath(root)!
  const reserved = new Set(reservedPaths.map(path => workspaceKey(path)))
  for (let suffix = 1; suffix <= (allowSuffix ? 1000 : 1); suffix++) {
    const path = join(parent, name + (suffix === 1 ? '' : '-' + suffix))
    if (reserved.has(workspaceKey(path))) {
      if (!allowSuffix) throw new HttpError(409, '这个项目已经存在。')
      continue
    }
    try {
      mkdirSync(path)
      return resolveWorkspacePath(path)!
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        if (!allowSuffix) throw new HttpError(409, '这个项目已经存在。')
        continue
      }
      throw error
    }
  }
  throw new HttpError(409, allowSuffix ? '同名项目过多，请换一个项目名称。' : '这个项目已经存在。')
}

export function projectHandoffContext(parent: ManagerChat) {
  const through = parent.memory ? parent.messages.findIndex(item => item.id === parent.memory!.throughId) : -1
  const messages: { role: string; text: string }[] = []
  let budget = 24000
  let omitted = false
  for (let index = parent.messages.length - 1; index > through; index--) {
    const item = parent.messages[index]
    if (!item.text.trim()) continue
    if (budget <= 0) { omitted = true; break }
    const clipped = item.text.length > budget
    // Preserve the latest corrections when a single historical message exceeds the budget.
    const text = clipped ? '[前文已节选]\n' + item.text.slice(-budget) : item.text
    messages.push({ role: item.role, text })
    budget -= text.length + 64
    omitted ||= clipped
  }
  return { ...(through >= 0 && parent.memory && { summary: parent.memory.text }),
    ...(omitted && { notice: '较早讨论已省略，请以完整交接任务、摘要和近期要求为准。' }), messages: messages.reverse() }
}
