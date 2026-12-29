import { Type } from 'typebox'
import { lstat, readdir, readFile, realpath, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { PromptTool } from './tool-prompt'

import type { SkillSetting } from '../shared/skills.js'
import { skillRoots } from './skill-roots.js'
import { disabledSkillIds, setSkillEnabled } from './skill-settings.js'
import { HttpError } from './http.js'

export type Skill = Pick<SkillSetting, 'id' | 'description' | 'file'>

async function skillFiles(root: string) {
  const entries = await readdir(root, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return []
    throw error
  })
  const files: Pick<SkillSetting, 'file' | 'deletePath'>[] = []
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name.startsWith('.')) continue
    const path = join(root, entry.name)
    if (entry.isFile() && entry.name.endsWith('.md')) files.push({ file: path, deletePath: path })
    if (entry.isSymbolicLink()) {
      const target = await realpath(path).catch(() => undefined)
      if (target && (await stat(target).catch(() => undefined))?.isDirectory()) {
        files.push({ file: join(target, 'SKILL.md'), deletePath: path })
      }
    }
    if (entry.isDirectory()) files.push({ file: join(path, 'SKILL.md'), deletePath: path })
  }
  return files
}

const maxSkillBytes = 1024 * 1024
async function readSkill(file: string, signal?: AbortSignal) {
  const info = await lstat(file)
  if (!info.isFile() || info.size > maxSkillBytes) throw new Error('需要不超过 1 MiB 的 Skill 文件。')
  return readFile(file, { encoding: 'utf8', signal })
}

function metadata(text: string) {
  const header = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text)?.[1]
  if (!header) return
  function field(name: string) {
    const match = new RegExp('^' + name + ':[ \\t]*([^\\r\\n]*)(?:\\r?\\n((?:[ \\t]+[^\\r\\n]*(?:\\r?\\n|$))*))?', 'm').exec(header!)
    if (!match) return ''
    const value = match[1].trim()
    if (/^[>|][-+]?$/.test(value)) return (match[2] ?? '').trim().replace(/\s+/g, ' ')
    return value.replace(/^(['"])(.*)\1$/, '$2')
  }
  const id = field('name'), description = field('description')
  if (/^[a-z0-9][a-z0-9-]{0,63}$/.test(id) && description) return { id, description, manual: field('disable-model-invocation') === 'true' }
}

async function installedSkills(roots: string[]) {
  const skills = new Map<string, Omit<SkillSetting, 'enabled'> & { manual: boolean }>()
  for (const root of roots) {
    for (const { file, deletePath } of await skillFiles(root)) {
      const text = await readSkill(file).catch(() => undefined)
      const info = text && metadata(text)
      if (info && !skills.has(info.id)) skills.set(info.id, { ...info, file, deletePath })
    }
  }
  return [...skills.values()]
}

// null lists the full picker; execution only exposes manual skills named in this turn.
export async function discoverSkills(roots = skillRoots(), userText: string | null = '') {
  const installed = await installedSkills(roots)
  const disabled = disabledSkillIds()
  const command = userText?.trimStart().split(/\s+/, 1)[0]
  return installed.filter(skill => !disabled.has(skill.id) && (!skill.manual || userText === null || command === '/' + skill.id))
}

export async function skillSettings(roots = skillRoots()): Promise<SkillSetting[]> {
  const installed = await installedSkills(roots)
  const disabled = disabledSkillIds()
  return installed.map(skill => ({ ...skill, enabled: !disabled.has(skill.id) }))
}

export async function updateSkillSetting(id: unknown, enabled: unknown) {
  if (typeof id !== 'string' || typeof enabled !== 'boolean') throw new HttpError(400, '请提供 Skill ID 和启用状态。')
  const installed = await installedSkills(skillRoots())
  if (!installed.some(skill => skill.id === id)) throw new HttpError(404, '找不到此 Skill，请刷新 Skills 页面。')
  setSkillEnabled(id, enabled)
  return { id, enabled }
}

export async function deleteSkill(id: unknown, file: unknown, roots = skillRoots()) {
  if (typeof id !== 'string' || typeof file !== 'string') throw new HttpError(400, '请指定要删除的 Skill。')
  const skill = (await installedSkills(roots)).find(item => item.id === id)
  if (!skill) throw new HttpError(404, '找不到此 Skill，请刷新 Skills 页面。')
  if (file !== skill.file) throw new HttpError(409, 'Skill 的安装位置已更改，请刷新后重试。')
  await rm(skill.deletePath, { recursive: skill.deletePath !== skill.file })
  const remaining = await skillSettings(roots)
  if (!remaining.some(item => item.id === id) && disabledSkillIds().has(id)) setSkillEnabled(id, true)
  return remaining
}

export function skillCatalog(skills: Skill[]) {
  return skills.map(({ id, description }) => ({ id, description }))
}

export const readSkillDescription = 'Read the instructions of an available skill by ID.'

export function skillTools(catalog: Skill[]): PromptTool[] {
  if (!catalog.length) return []
  const disabled = disabledSkillIds()
  const skills = catalog.filter(skill => !disabled.has(skill.id))
  if (!skills.length) return []
  const parameters = Type.Object({ id: Type.String() })
  const tool: PromptTool<typeof parameters> = {
    name: 'read_skill', label: '读取 Skill', description: readSkillDescription, parameters,
    skillCatalog: skills.map(({ id, description, file }) => ({ id, description, location: file })),
    async execute(_call, { id }, signal) {
      const skill = skills.find(item => item.id === id)
      if (!skill) throw new Error('此 Skill 未启用。')
      const text = await readSkill(skill.file, signal)
      if (metadata(text)?.id !== id) throw new Error('Skill 文件已更改，请重新加载。')
      return { content: [{ type: 'text', text }], details: {} }
    },
  }
  return [tool]
}
