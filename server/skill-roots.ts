import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

function projectSkillRoots(project: string) {
  return ['.pi', '.agents', '.codex', '.claude', '.cursor'].map(agent => join(project, agent, 'skills'))
}

export function workspaceSkillRoots(workspace?: string) {
  return [...new Set([...(workspace ? projectSkillRoots(workspace) : []), ...skillRoots()])]
}

export function skillRoots(project = process.cwd(), home = homedir(), env: NodeJS.ProcessEnv = process.env) {
  const roots = [
    ...projectSkillRoots(project),
    resolve(project, env.PI_CODING_AGENT_DIR || join(home, '.pi', 'agent'), 'skills'),
    join(home, '.agents', 'skills'),
    ...(env.CODEX_HOME ? [resolve(project, env.CODEX_HOME, 'skills')] : []),
    ...['.codex', '.claude', '.cursor'].map(agent => join(home, agent, 'skills')),
  ]
  return [...new Set(roots)]
}
