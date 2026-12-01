import assert from 'node:assert/strict'
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { discoverAgents } from './agents'
import { deleteSkill, discoverSkills, skillTools, skillSettings, updateSkillSetting } from './skills'
import { setSkillEnabled } from './skill-settings'
import { Store } from './store'

test('global skill switches persist independently and constrain the runtime reader', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'alpha-skill-switches-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const prior = { data: process.env.ALPHA_DATA_DIR, pi: process.env.PI_CODING_AGENT_DIR }
  process.env.ALPHA_DATA_DIR = process.env.PI_CODING_AGENT_DIR = dir
  t.after(() => {
    if (prior.data === undefined) delete process.env.ALPHA_DATA_DIR
    else process.env.ALPHA_DATA_DIR = prior.data
    if (prior.pi === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = prior.pi
  })
  new Store(dir, []).close()
  const ids = ['switch-test-edit', 'switch-test-review']
  for (const id of ids) {
    const root = join(dir, 'skills', id)
    await mkdir(root, { recursive: true })
    await writeFile(join(root, 'SKILL.md'), `---\nname: ${id}\ndescription: ${id} description\n---\n${id} instructions`)
  }
  const states = async () => (await skillSettings()).filter(skill => ids.includes(skill.id)).map(skill => skill.enabled)
  assert.deepEqual(await states(), [true, true])
  await updateSkillSetting(ids[0], false)
  new Store(dir, []).close()
  assert.deepEqual(await states(), [false, true])
  const discovery = await discoverAgents(false)
  assert.deepEqual(discovery.skills?.filter(skill => ids.includes(skill.id)).map(skill => skill.id), [ids[1]])
  const active = await discoverSkills()
  const resources = skillTools(active)
  assert.ok(!resources[0].skillCatalog?.some(skill => skill.id === ids[0]))
  await assert.rejects(resources[0].execute('call', { id: ids[0] }), /未启用/)
  assert.match(JSON.stringify(await resources[0].execute('call', { id: ids[1] })), /switch-test-review instructions/)
  await assert.rejects(updateSkillSetting(ids[0], 'true'), /启用状态/)
  await assert.rejects(updateSkillSetting('missing-switch-test', false), /找不到/)
  await Promise.all([updateSkillSetting(ids[0], true), updateSkillSetting(ids[1], false)])
  assert.deepEqual(await states(), [true, false])
  const restored = skillTools(await discoverSkills())
  assert.match(JSON.stringify(await restored[0].execute('call', { id: ids[0] })), /switch-test-edit instructions/)
  await assert.rejects(restored[0].execute('call', { id: ids[1] }), /未启用/)
})

test('delete only the selected installation and rediscover any shadowed copy', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'alpha-skill-delete-'))
  const previous = process.env.ALPHA_DATA_DIR
  process.env.ALPHA_DATA_DIR = dir
  t.after(async () => {
    if (previous === undefined) delete process.env.ALPHA_DATA_DIR
    else process.env.ALPHA_DATA_DIR = previous
    await rm(dir, { recursive: true, force: true })
  })
  new Store(dir, []).close()
  const roots = [join(dir, 'project'), join(dir, 'user')]
  const folder = join(roots[0], 'folder-name'), packaged = join(folder, 'SKILL.md')
  const standalone = join(roots[1], 'SKILL.md'), sibling = join(roots[1], 'notes.txt')
  const id = 'delete-fixture'
  const content = `---\nname: ${id}\ndescription: test\n---\n`
  await mkdir(folder, { recursive: true })
  await mkdir(roots[1])
  await writeFile(packaged, content)
  await writeFile(join(folder, 'instructions.txt'), 'package asset')
  await writeFile(standalone, content)
  await writeFile(sibling, 'keep')
  setSkillEnabled(id, false)
  assert.deepEqual((await skillSettings(roots)).map(skill => skill.deletePath), [folder])
  await assert.rejects(deleteSkill(id, sibling, roots), { status: 409 })
  await assert.rejects(deleteSkill('../project', packaged, roots), { status: 404 })
  const remaining = await deleteSkill(id, packaged, roots)
  assert.deepEqual(remaining, [{ id, description: 'test', file: standalone, deletePath: standalone, enabled: false }])
  await assert.rejects(lstat(folder), { code: 'ENOENT' })
  await assert.rejects(deleteSkill(id, packaged, roots), { status: 409 })
  assert.deepEqual(await deleteSkill(id, standalone, roots), [])
  assert.equal(await readFile(sibling, 'utf8'), 'keep')
  await writeFile(standalone, content)
  assert.equal((await skillSettings(roots))[0].enabled, true)
})
