import type { AgentTool } from '@mariozechner/pi-agent-core'
import type { TSchema } from '@mariozechner/pi-ai'

export interface PromptTool<P extends TSchema = TSchema> extends AgentTool<P> {
  promptGuidelines?: readonly string[]
  skillCatalog?: readonly { id: string; description: string; location: string }[]
}

export function withToolInstructions(instructions: string, tools: readonly PromptTool[]) {
  if (!tools.length) return instructions
  const sections = [instructions]
  // External tools have provider declarations too. Only promote locally authored guidance
  // into system instructions, never an MCP server's description or a tool result.
  const rules = [...new Set(tools.flatMap(tool => tool.promptGuidelines ?? []).map(rule => rule.trim()).filter(Boolean))]
  if (rules.length) sections.push('<rules>\n' + rules.map(rule => '- ' + rule).join('\n') + '\n</rules>')
  const skills = tools.flatMap(tool => tool.skillCatalog ?? [])
  if (skills.length) sections.push('<available_skills>\n' + JSON.stringify(skills).replaceAll('<', '\\u003c') + '\n</available_skills>')
  return sections.join('\n\n')
}
