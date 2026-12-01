// Run against tests/manager-steering-fixture.mjs on port 5566.
import assert from 'node:assert/strict'
import { base, click, fixture, scenario, send, waitForMessage } from './ego-ui.mjs'

const { provider } = await fixture('fixture')
await scenario('manager message edit', async page => {
  await page.goto(base + '/#/manager')
  await click(page, 'loc=role:button[name="新对话"]')
  async function turn(marker) {
    await send(page, 'edit-case:' + marker)
    await waitForMessage(page, '编辑测试回复 ' + marker)
  }
  async function transcript() {
    return page.evaluate(() => [...document.querySelectorAll('[role=log] article')].map(item => item.innerText))
  }
  const trace = async () => (await (await fetch(provider + '/trace')).json()).filter(req => req.kind === 'edit')
  await turn('first')
  await turn('middle')
  await turn('tail')
  const original = await transcript()
  const baseline = (await trace()).length
  const middle = '[role=log] article:nth-of-type(3) button[aria-label="编辑消息"]'
  const editor = 'textarea[aria-label="编辑消息"]'
  assert.deepEqual(await page.evaluate(selector => {
    const button = document.querySelector(selector)
    return [button.title, button.textContent.trim(), !!button.querySelector('svg[aria-hidden="true"]')]
  }, middle), ['编辑消息', '', true])
  await click(page, middle)
  assert.equal(await page.evaluate(selector => document.querySelector(selector).value, editor), 'edit-case:middle')
  await page.fill(editor, '取消的修改')
  await click(page, 'loc=role:button[name="取消"]')
  assert.deepEqual(await transcript(), original)
  assert.equal((await trace()).length, baseline)

  await click(page, middle)
  await page.fill(editor, 'edit-case:changed')
  await click(page, 'loc=role:button[name="保存并重新发送"]')
  await waitForMessage(page, '编辑测试回复 changed')
  const revised = await transcript()
  assert.equal(revised.length, 4)
  assert.deepEqual(revised.slice(0, 2), original.slice(0, 2))
  const calls = await trace()
  assert.equal(calls.length, baseline + 1)
  assert.doesNotMatch(calls.at(-1).input, /edit-case:(middle|tail)|编辑测试回复 (middle|tail)/)
  await page.reload()
  await waitForMessage(page, '编辑测试回复 changed')
  assert.deepEqual(await transcript(), revised)
  await turn('continue')
  const input = (await trace()).at(-1).input
  assert.match(input, /edit-case:first/)
  assert.match(input, /编辑测试回复 changed/)
  assert.doesNotMatch(input, /edit-case:(middle|tail)|编辑测试回复 (middle|tail)/)
})
