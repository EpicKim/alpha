// Start node tests/manager-steering-fixture.mjs on port 5566.
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { base, click, fixture, scenario, send, waitForMessage } from './ego-ui.mjs'

const { defaultModel, provider } = await fixture('fixture')
const trace = async () => (await fetch(provider + '/trace')).json()
async function waitTrace(predicate) {
  const deadline = Date.now() + 30000
  do {
    if (predicate(await trace())) return
    await delay(100)
  } while (Date.now() < deadline)
  throw new Error('等待测试模型调用超时')
}

await scenario('manager steering', async page => {
  await page.goto(base + '/#/manager')
  const trigger = 'button.model-trigger'
  const chooseModel = id => click(page, `.model-list input:is([value="${id}"], [value$="/${id}"])`)
  await click(page, trigger)
  await chooseModel(defaultModel)
  await click(page, 'dialog[open] button[aria-label="关闭"]')
  await send(page, '执行原任务')
  await waitForMessage(page, '原任务正在写笔记')
  await send(page, '补充一，进度如何？')
  await send(page, '补充二，请继续原任务')
  await click(page, trigger)
  await chooseModel(defaultModel + '-next')
  await click(page, '.model-levels input[value="high"]')
  await click(page, 'dialog[open] button[aria-label="关闭"]')
  await page.waitForFunction(() => window.testHighApplied)
  await fetch(provider + '/release/direct', { method: 'POST' })
  const turns = [
    ['user', '执行原任务'], ['assistant', '原任务正在写笔记'],
    ['user', '补充一，进度如何？'], ['assistant', '第一条补充已单独处理'],
    ['user', '补充二，请继续原任务'], ['assistant', '原任务及两条补充已完成'],
  ]
  async function checkOrder() {
    await waitForMessage(page, turns.at(-1)[1])
    const original = await page.evaluate(() => {
      const article = [...document.querySelectorAll('[role=log] article')].find(article => article.innerText.includes('原任务正在写笔记'))
      const expander = article?.querySelector('button[aria-expanded=false]')
      if (expander) expander.click()
      return !!article
    })
    assert.ok(original)
    await page.waitForSelector('[role=log] .agent-tool[data-state=succeeded]')
    const articles = await page.evaluate(() => [...document.querySelectorAll('[role=log] article')].map(article => ({
      role: article.classList.contains('mgr-user') ? 'user' : 'assistant', text: article.innerText,
    })))
    for (const [index, [role, value]] of turns.entries()) {
      assert.equal(articles[index]?.role, role)
      assert.ok(articles[index].text.includes(value), '错误的消息顺序：' + value)
      assert.equal(articles.filter(article => article.text.includes(value)).length, 1)
    }
    assert.ok(articles[1].text.indexOf('write_file') > articles[1].text.indexOf('原任务正在写笔记'))
  }
  await checkOrder()
  await page.reload()
  await checkOrder()
  const direct = (await trace()).filter(request => request.kind === 'direct')
  assert.equal(direct.length, 3)
  assert.ok(!direct[1].input.includes('补充二') && direct[1].input.includes('补充一') && direct[2].input.includes('补充二'))
  assert.ok(direct.slice(1).every(call => call.model === defaultModel + '-next' && call.effort === 'high'))
  await click(page, 'loc=role:button[name="新对话"]')
  await send(page, '启动两个 subagent：校对和排版')
  await waitTrace(requests => ['proof', 'layout'].every(kind => requests.some(req => req.kind === kind)))
  const queue = '.mgr-queue-node[data-status="running"]'
  await page.waitForFunction(() => document.querySelectorAll('.mgr-queue-node[data-status="running"]').length === 2)
  assert.equal(await page.evaluate(() => !!document.querySelector('.mgr-split')), false)
  await page.waitForSelector('.workspace-row[data-selected="true"][data-working="true"]')
  await click(page, queue)
  await page.waitForFunction(() => document.querySelectorAll('.mgr-specialists .mgr-agent').length === 2)
  await click(page, '[aria-label="收起工作流"]')
  await page.waitForFunction(() => !document.querySelector('.mgr-specialists .mgr-agent'))
  assert.equal(await page.evaluate(() => !!document.querySelector('.mgr-split')), false)
  await click(page, queue)
  await page.evaluate(() => Promise.all(document.querySelector('.mgr-body').getAnimations().map(animation => animation.finished)))
  const layout = await page.evaluate(() => {
    const chat = document.querySelector('.mgr-conversation').getBoundingClientRect()
    const specialists = document.querySelector('.mgr-specialists').getBoundingClientRect()
    return { gap: specialists.left - chat.right, widthDifference: Math.abs(specialists.width - chat.width) }
  })
  assert.ok(layout.gap >= 0 && layout.widthDifference <= 1)
  await send(page, '只通知校对 subagent 调整要求')
  assert.equal(await page.evaluate(() => document.querySelectorAll('[role=log] .mgr-agent').length), 0)
  await waitTrace(requests => requests.some(req => req.kind === 'notify'))
  await waitForMessage(page, '正在向「校对」投递指令')
  await fetch(provider + '/release/children', { method: 'POST' })
  await waitForMessage(page, '已核对 subagent 接收回执')
  await page.waitForFunction(() => document.querySelectorAll('.mgr-queue-node[data-status="succeeded"]').length === 2)
  assert.ok(await page.evaluate(() => !!document.querySelector('.mgr-split')))
  await click(page, '[aria-label="收起工作流"]')
  await click(page, '.mgr-queue-node[data-status="succeeded"]')
  await page.waitForSelector('.mgr-specialists .mgr-agent .status.succeeded')
  const requests = await trace(), instruction = '仅校对 subagent 执行定向补充'
  assert.ok(requests.some(req => req.kind === 'receipt' && req.input.includes('已收到指令')))
  assert.ok(requests.some(req => req.kind === 'proof' && req.input.includes(instruction)))
  assert.ok(!requests.some(req => req.kind === 'layout' && req.input.includes(instruction)))
  await waitTrace(items => items.some(item => item.kind === 'submit_workflow_report'))
  assert.equal(await page.evaluate(() => document.querySelector('.mgr-pane-heading').textContent.includes('运行详情')), false)
  await page.waitForSelector('.workspace-row[data-selected="true"]:not([data-working])')
  await page.goto(base + '/#/runs')
  await click(page, '.run-row')
  await page.waitForFunction(() => document.querySelector('.run-manager-report')?.textContent.includes('校对已按补充要求完成'))
  const runs = await (await fetch(base + '/api/runs')).json()
  assert.equal(runs.length, 1)
  assert.equal(runs[0].status, 'succeeded')
  assert.ok(runs[0].subagents.every(node => node.status === 'succeeded'))
}, function trackChoice() {
  const original = window.fetch.bind(window)
  window.fetch = async (url, init) => {
    const response = await original(url, init)
    if (typeof url === 'string' && url.endsWith('/choice') && response.ok && (await response.clone().json()).reasoningEffort === 'high') {
      window.testHighApplied = true
    }
    return response
  }
})
