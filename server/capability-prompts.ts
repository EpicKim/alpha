import { desktopDescription } from './desktop-control.js'
import { browserUseDescription } from './ego-browser.js'
import { grepDescription } from './grep.js'
import { generateImageDescription } from './image-generation.js'
import { memoryToolDescription } from './memory-tool.js'
import { readSkillDescription } from './skills.js'
import { spawnDescription } from './subagents.js'
import { sendMessageDescription } from './team-tools.js'

// The capability page shows each tool's own prompt, so both sides read the same text.
export function capabilityDescriptions(): Record<string, string> {
  return {
    browser_use: browserUseDescription,
    computer_use: desktopDescription,
    generate_image: generateImageDescription,
    grep: grepDescription,
    memory: memoryToolDescription,
    read_skill: readSkillDescription,
    send_message: sendMessageDescription,
    spawn: spawnDescription,
  }
}
