import type { AgentTool } from '@mariozechner/pi-agent-core'
import type { TSchema } from '@mariozechner/pi-ai'

export interface PromptTool<P extends TSchema = TSchema> extends AgentTool<P> {
  skillCatalog?: readonly { id: string; description: string; location: string }[]
}

export function withToolInstructions(instructions: string, tools: readonly PromptTool[]) {
  if (!tools.length) return instructions
  const sections = [instructions]
  const skills = tools.flatMap(tool => tool.skillCatalog ?? [])
  if (skills.length) sections.push('<available_skills>\n' + JSON.stringify(skills).replaceAll('<', '\\u003c') + '\n</available_skills>')
  return sections.join('\n\n')
}
