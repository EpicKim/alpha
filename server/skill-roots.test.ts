import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { skillRoots } from './skill-roots.js'
import { discoverSkills } from './skills.js'

test('discover project and user skills in priority order, including both Codex homes', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'alpha-roots-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const project = join(dir, 'project'), home = join(dir, 'home')
  const codex = join(dir, 'custom codex')
  const roots = skillRoots(project, home, { CODEX_HOME: codex })
  assert.deepEqual(await discoverSkills(roots), [])
  const fixtures = [
    [project, '.codex', 'project-codex'], [project, '.claude', 'project-claude'],
    [project, '.cursor', 'project-cursor'], [home, '.codex', 'user-codex'],
    [home, '.claude', 'user-claude'], [home, '.cursor', 'user-cursor'],
    [codex, '', 'custom-codex'],
  ]
  for (const [base, agent, id] of fixtures) {
    for (const name of [id, 'shared']) {
      const folder = join(base, agent, 'skills', name)
      await mkdir(folder, { recursive: true })
      await writeFile(join(folder, 'SKILL.md'), `---\nname: ${name}\ndescription: ${id}\n---\n`)
    }
  }
  const found = await discoverSkills(roots)
  assert.deepEqual(found.map(s => s.id).sort(), [...fixtures.map(f => f[2]), 'shared'].sort())
  assert.equal(found.find(s => s.id === 'shared')?.description, 'project-codex')
})
