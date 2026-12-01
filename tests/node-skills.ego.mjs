// Run against a development instance on 5566. Workflow updates stay in this tab.
import assert from 'node:assert/strict'
import { base, click, scenario } from './ego-ui.mjs'

function mockSkills() {
  const original = window.fetch.bind(window)
  const skills = [{ id: 'copy-edit', description: '编辑材料' }, { id: 'review', description: '复查材料' }]
  const legacy = { id: 'skill-test', name: 'Skill 测试', description: '', updatedAt: '', edges: [], subagents: [
    { id: 'legacy', agentAlias: '画师', prompt: '绘制插画', agent: 'pi', skillIds: ['copy-edit'], position: { x: 0, y: 0 } },
  ] }
  window.fetch = async (url, init) => {
    if (url === '/api/manager/settings/memory') return Response.json({ content: '', path: 'MEMORY.md', version: 'fixture' })
    if (url === '/api/manager/skills') return Response.json(skills.map(skill => ({ ...skill, enabled: true, file: skill.id + '.md', deletePath: skill.id + '.md' })))
    if (url === '/api/agents') return Response.json({ agents: [], sources: [], selectedSource: null, skills })
    const saved = () => JSON.parse(sessionStorage.getItem('testWorkflow') ?? JSON.stringify(legacy))
    if (url.split('?')[0] === '/api/workflows') return Response.json([saved()])
    if (url === '/api/workflows/skill-test') {
      if (init?.method === 'PUT') sessionStorage.setItem('testWorkflow', init.body)
      return Response.json(saved())
    }
    return original(url, init)
  }
}

await scenario('workflow subagent skills', async page => {
  await page.goto(base + '/#/manager-settings')
  await click(page, 'loc=role:button[name="Skills"]')
  await page.waitForFunction(() => [...document.querySelectorAll('[aria-labelledby=manager-skills-title] h3')].map(name => name.textContent).join() === 'copy-edit,review')
  await page.goto(base + '/#/w/skill-test')
  const edit = () => click(page, '[aria-label="编辑画师"]')
  await page.waitForSelector('.wf-node-card')
  assert.equal(await page.evaluate(() => document.querySelector('.wf-node-card')?.innerText.match(/画师/g)?.length), 1)
  await edit()
  await page.waitForSelector('.workflow-form')
  assert.equal(await page.evaluate(() => document.querySelector('.workflow-form').textContent.includes('任务名称')), false)
  assert.equal(await page.evaluate(() => !!document.querySelector('[aria-label="启用 Skill"]')), false)
  await click(page, 'loc=role:button[name="保存修改"]')
  await page.waitForFunction(() => sessionStorage.getItem('testWorkflow') !== null)
  const node = await page.evaluate(() => JSON.parse(sessionStorage.getItem('testWorkflow')).subagents[0])
  assert.equal(node.agentAlias, '画师')
  assert.ok(!('name' in node) && !('skillIds' in node))
}, mockSkills)
