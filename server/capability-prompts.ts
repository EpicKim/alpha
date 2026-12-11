import { homedir } from 'node:os'
import { alphaControlDescription } from './alpha-control.js'
import { macDesktopDescription } from './desktop-control.js'
import { windowsDesktopDescription } from './desktop-control-windows.js'
import { browserUseDescription } from './ego-browser.js'
import { generateImageDescription } from './image-generation.js'
import { memoryToolDescription } from './memory-tool.js'
import { queryAgentsDescription } from './project-agent-tool.js'
import { readSkillDescription } from './skills.js'
import { spawnDescription } from './subagents.js'
import { sendMessageDescription } from './team-tools.js'

// The capability page shows each tool's own prompt, so both sides read the same text.
export function capabilityDescriptions(): Record<string, string> {
  return {
    browser_use: browserUseDescription,
    computer_use: process.platform === 'win32' ? windowsDesktopDescription : macDesktopDescription,
    generate_image: generateImageDescription,
    memory: memoryToolDescription,
    query_agents: queryAgentsDescription,
    read_skill: readSkillDescription,
    send_message: sendMessageDescription,
    spawn: spawnDescription,
    alpha_control: alphaControlDescription(homedir()),
  }
}
