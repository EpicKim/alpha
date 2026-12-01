import type { AgentTool } from '@mariozechner/pi-agent-core'
import { Type } from '@mariozechner/pi-ai'

export interface WorkflowMaterial { label: string; text: string }

// UTF-16 units, shared across the entire text handoff regardless of fan-in.
export const workflowTextBudget = 16_000
const pageSize = 4096

export function workflowContext(materials: WorkflowMaterial[], header = '') {
  const texts = materials.map(item => item.text)
  const length = texts.reduce((size, value) => size + value.length + 2, header.length)
  if (length <= workflowTextBudget) return { prompt: [header, ...texts].filter(Boolean).join('\n\n'), compact: false }

  const sections = [header, `交接材料共 ${materials.length} 项。下列为摘录；按需用 read_workflow_material 读取原文，编号 0 是完整目录。`].filter(Boolean)
  // Preserve the beginning (role/goal) and end (late instructions/review protocol)
  // even for graphs with hundreds of dependency reports.
  const visible = materials.map((item, index) => ({ ...item, id: index + 1 }))
    .filter(({ id }) => id <= 24 || id > materials.length - 24)
  const available = workflowTextBudget - sections.join('\n\n').length
  const perItem = Math.floor(available / visible.length)
  for (const { id, label, text } of visible) {
    const prefix = `[${id}] ${label.slice(0, 80)}\n`
    const room = perItem - prefix.length - 2
    const tail = Math.floor((room - 5) / 3)
    const excerpt = text.length <= room ? text : text.slice(0, room - tail - 5) + '\n……\n' + text.slice(-tail)
    sections.push(prefix + excerpt)
  }
  return { prompt: sections.join('\n\n'), compact: true }
}

const parameters = Type.Object({
  section: Type.Integer({ minimum: 0, description: '交接材料编号。0 为目录。' }),
  find: Type.Optional(Type.String({ minLength: 1, maxLength: 256, description: '可选，直接定位到该原文片段。' })),
  offset: Type.Optional(Type.Integer({ minimum: 0, description: '从第几个 UTF-16 字符开始，默认 0。' })),
})

export function workflowMaterialTool(materials: () => WorkflowMaterial[]): AgentTool<typeof parameters> {
  return {
    name: 'read_workflow_material', label: '读取工作流交接材料',
    description: '分页读取本轮交接的完整原文。目录列出编号、名称和长度。按需读取有关页，用 nextOffset 继续。', parameters,
    async execute(_id, { section, find, offset = 0 }, signal) {
      signal?.throwIfAborted()
      const entries = materials()
      const text = section === 0 ? entries.map(({ label, text }, i) => `[${i + 1}] ${label} (${text.length})`).join('\n') : entries[section - 1]?.text
      if (text === undefined || !Number.isSafeInteger(offset) || offset < 0 || offset > text.length) throw new Error('材料编号或起始位置无效。')
      const match = find ? text.indexOf(find, offset) : offset
      if (match === -1) return { content: [{ type: 'text', text: '未找到匹配片段。' }], details: {} }
      const start = find ? Math.max(offset, match - 128) : offset
      const end = Math.min(text.length, start + pageSize)
      const page = { section, offset: start, nextOffset: end < text.length ? end : null, text: text.slice(start, end) }
      return { content: [{ type: 'text', text: JSON.stringify(page) }], details: {} }
    },
  }
}
