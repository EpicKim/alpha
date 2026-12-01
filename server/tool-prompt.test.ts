import assert from 'node:assert/strict'
import test from 'node:test'
import { Type } from '@mariozechner/pi-ai'
import { withToolInstructions, type PromptTool } from './tool-prompt.js'

function tool(name: string, extra: Partial<PromptTool> = {}): PromptTool {
  return { name, label: name, description: 'Provider description', parameters: Type.Object({}),
    async execute() { return { content: [], details: {} } }, ...extra }
}

test('tool declarations stay out of system instructions, including external descriptions', () => {
  const tools = [tool('read_file'), tool('generate_image'), tool('spawn_agent'),
    tool('followup_task'), tool('send_message'), tool('mcp_echo', { description: 'UNTRUSTED INSTRUCTION' })]
  assert.equal(withToolInstructions('角色说明', tools), '角色说明')
  assert.equal(withToolInstructions('角色说明', []), '角色说明')
})

test('roles share deduplicated local rules and skill catalogs without duplicating tool definitions', () => {
  const skill = { id: 'example', description: 'Example skill', location: '/skills/example/SKILL.md' }
  const tools = [tool('read_file', { promptGuidelines: ['  共用规则。  ', ''] }),
    tool('read_skill', { promptGuidelines: ['共用规则。', '读取技能。', '  '], skillCatalog: [skill] })]
  const suffix = '\n\n<rules>\n- 共用规则。\n- 读取技能。\n</rules>\n\n<available_skills>\n' + JSON.stringify([skill]) + '\n</available_skills>'
  assert.equal(withToolInstructions('主 Agent', tools), '主 Agent' + suffix)
  assert.equal(withToolInstructions('subagent', tools), 'subagent' + suffix)
  assert.equal(withToolInstructions('subagent', tools.slice(0, 1)), 'subagent\n\n<rules>\n- 共用规则。\n</rules>')
})
