// Start a fresh tests/manager-steering-fixture.mjs (5566). Each subagent waits
// for release before its final answer, so running and finished states are observable.
import assert from 'node:assert/strict'
import { base, click, fixture, scenario, send, waitForMessage } from './ego-ui.mjs'
const { defaultModel, provider } = await fixture('fixture')
await scenario('subagent transcripts', async page => {
  await page.goto(base + '/#/manager')
  await click(page, 'button.model-trigger')
  await click(page, `.model-list input:is([value="${defaultModel}"], [value$="/${defaultModel}"])`)
  await click(page, 'dialog[open] [aria-label="关闭"]')
  const release = async gate => assert.ok((await fetch(provider + '/release/' + gate, { method: 'POST' })).ok)
  function entry(tag) {
    const owner = tag.split(':')[1]
    if (owner === 'manager') return `.mgr-conversation .mgr-author .helper-dot[aria-label$="${tag}"]`
    return `.mgr-specialists article.mgr-agent[aria-label="${owner}"] .helper-dot[aria-label$="${tag}"]`
  }
  async function open(tag) {
    await page.waitForSelector(entry(tag), { state: 'visible' })
    assert.equal(await page.evaluate(() => !!document.querySelector('.mgr-split')), !tag.startsWith('helper-test:manager:'))
    assert.equal(await page.evaluate(() => document.querySelectorAll('.helper-list').length), 0)
    await click(page, entry(tag))
    await page.waitForFunction(tag => document.querySelector('dialog[open] .helper-record h3')?.textContent === tag, tag)
    assert.ok(await page.evaluate(() => document.querySelector('.helper-record .status.running') !== null))
  }
  async function finish(tag) {
    await release(tag + ':finish')
    await page.waitForFunction(tag =>
      !document.querySelector('dialog[open] .helper-record') &&
      !Array.from(document.querySelectorAll('.helper-dot, .helper-row')).some(button => button.getAttribute('aria-label')?.includes(tag)), tag)
  }
  for (const [message, owners] of [['subagent 验收 alpha', ['manager']], ['启动 subagent 验收工作流，由 alpha 和 beta 负责', ['alpha', 'beta']]]) {
    if (owners.length > 1) await click(page, 'loc=role:button[name="新对话"]')
    await send(page, message)
    if (owners.length > 1) await click(page, '.mgr-queue-node')
    for (const owner of owners) {
      const tag = `helper-test:${owner}:fast`
      await open(tag)
      await finish(tag)
    }
    for (const owner of owners) {
      const tag = `helper-test:${owner}:slow`
      await open(tag)
      await release(tag)
      await page.waitForFunction(tag => {
        const record = document.querySelector('dialog[open] .helper-record')
        return record?.innerText.includes(tag + ':reading') && !!record.querySelector('.agent-tool[data-state=succeeded]')
      }, tag)
      await finish(tag)
    }
    if (owners.length === 1) await waitForMessage(page, '已收到 manager/slow；已收到 manager/fast')
    else await page.waitForFunction(() => document.querySelectorAll('.mgr-queue-node[data-status="succeeded"]').length === 2)
    await page.reload()
    if (owners.length > 1) await click(page, '.mgr-queue-node')
    for (const owner of owners) {
      const selector = owners.length === 1 ? '[role=log]' : '.mgr-specialists'
      await page.waitForFunction(({ selector, text }) => document.querySelector(selector)?.innerText.includes(text),
        { selector, text: `已收到 ${owner}/slow；已收到 ${owner}/fast` })
    }
    assert.equal(await page.evaluate(() => document.querySelectorAll('.helper-list, .helper-dots, .helper-record').length), 0)
  }
})
