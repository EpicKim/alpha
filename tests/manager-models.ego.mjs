// Run against a development instance on 5566. Model and chat data are local to the test tab.
import assert from 'node:assert/strict'
import { base, click, scenario, send } from './ego-ui.mjs'

function mockModels() {
  sessionStorage.setItem('alpha.manager.new', 'obsolete-draft')
  if (!sessionStorage.getItem('testWorkspaceHistory'))
    sessionStorage.setItem('testWorkspaceHistory', JSON.stringify({ revision: 0, history: { current: '', paths: ['/model-test-workspace'] } }))
  const original = window.fetch.bind(window)
  const json = (key, fallback) => JSON.parse(sessionStorage.getItem(key) ?? JSON.stringify(fallback))
  window.fetch = async (url, init) => {
    if (url === '/api/manager/settings/model-choice') {
      const { modelChoice } = JSON.parse(init.body)
      if (sessionStorage.getItem('interruptWrite')) {
        sessionStorage.removeItem('interruptWrite')
        await new Promise(() => {}) // Refresh before the first write can reach the server.
      }
      if (sessionStorage.getItem('failWrite')) {
        await new Promise(resolve => { window.rejectWrite = resolve })
        sessionStorage.removeItem('failWrite')
        return Response.json({ error: '测试保存失败' }, { status: 503 })
      }
      sessionStorage.setItem('testPreference', JSON.stringify(modelChoice))
      return Response.json(modelChoice)
    }
    if (url.split('?')[0] === '/api/manager/models') {
      if (sessionStorage.getItem('holdCatalog')) await new Promise(resolve => { window.releaseCatalog = resolve })
      const models = [{ id: 'basic', efforts: [] }]
      if (!sessionStorage.getItem('retired')) models.push({ id: 'reasoner', efforts: ['low', 'medium', 'high'] })
      return Response.json({ agent: 'pi', defaultModel: 'basic', preferredChoice: json('testPreference', null), models })
    }
    const chats = json('testChats', {})
    if (url === '/api/manager/chats') return Response.json(Object.values(chats))
    const match = /^\/api\/manager\/chats\/([^/]+)(\/(?:messages|choice))?$/.exec(url)
    if (!match) return original(url, init)
    const [, id, action] = match
    if (action === '/choice') {
      chats[id].modelChoice = JSON.parse(init.body).modelChoice
      sessionStorage.setItem('testChats', JSON.stringify(chats))
      sessionStorage.setItem('testPreference', JSON.stringify(chats[id].modelChoice))
      return Response.json(chats[id].modelChoice)
    }
    if (action === '/messages') {
      const request = JSON.parse(init.body)
      const now = new Date().toISOString()
      chats[id] = { id, title: request.text, status: 'ready', updatedAt: now, workspacePath: request.workspacePath, modelChoice: request.modelChoice,
        messages: [{ id: request.requestId, role: 'user', text: request.text, createdAt: now }] }
      sessionStorage.setItem('testChats', JSON.stringify(chats))
      sessionStorage.setItem('testRequests', JSON.stringify([...json('testRequests', []), { id, ...request }]))
    }
    return Response.json(chats[id])
  }
}

await scenario('manager models', async page => {
  const trigger = 'button.model-trigger'
  const selected = (model, strength = '') => page.waitForFunction(expected => {
    const trigger = document.querySelector('button.model-trigger')
    return trigger?.querySelector('strong')?.textContent === expected.model &&
      (trigger.querySelector('small')?.textContent ?? '') === expected.strength
  }, { model, strength })
  await page.goto(base + '/#/manager')
  await selected('basic')
  await click(page, trigger)
  await click(page, '.model-list label:has(input[value="basic"])')
  await page.waitForFunction(() => !document.querySelector('.model-levels input') && document.querySelector('.model-levels')?.textContent.includes('无可调强度'))
  await page.evaluate(() => sessionStorage.setItem('interruptWrite', '1'))
  await click(page, '.model-list label:has(input[value="reasoner"])')
  await page.waitForFunction(() => !!document.querySelector('.model-levels input[value=""]:checked'))
  await click(page, '.model-levels label:has(input[value="medium"])')
  await page.reload()
  await selected('reasoner', '中强度')
  await page.waitForFunction(() => JSON.parse(sessionStorage.getItem('testPreference'))?.reasoningEffort === 'medium')
  await send(page, '刷新后发送')
  await click(page, 'loc=role:button[name="新对话"]')
  await selected('reasoner', '中强度')
  await page.reload()
  await selected('reasoner', '中强度')
  await send(page, '新对话首条消息')
  const requests = await page.evaluate(() => JSON.parse(sessionStorage.getItem('testRequests')))
  assert.equal(requests.length, 2)
  assert.notEqual(requests[0].id, 'obsolete-draft')
  assert.notEqual(requests[0].id, requests[1].id)
  assert.deepEqual(requests[0].modelChoice, { agent: 'pi', model: 'reasoner', reasoningEffort: 'medium' })
  assert.deepEqual(requests[1].modelChoice, { agent: 'pi', model: 'reasoner', reasoningEffort: 'medium' })
  await click(page, 'loc=role:button[name="对话记录"]')
  await click(page, 'loc=role:button[name="刷新后发送"]')
  await selected('reasoner', '中强度')
  await click(page, trigger)
  await click(page, '.model-levels label:has(input[value="low"])')
  await page.waitForFunction(id => JSON.parse(sessionStorage.getItem('testChats'))[id].modelChoice.reasoningEffort === 'low', requests[0].id)
  await page.reload()
  await selected('reasoner', '低强度')
  await click(page, 'loc=role:button[name="新对话首条消息"]')
  await selected('reasoner', '中强度')
  await click(page, 'loc=role:button[name="刷新后发送"]')
  await selected('reasoner', '低强度')
  // A second client changed the server preference while this tab stayed open.
  await page.evaluate(() => {
    localStorage.setItem('alpha.manager.models', JSON.stringify({ agent: 'pi', defaultModel: 'obsolete', models: [{ id: 'obsolete', efforts: [] }] }))
    sessionStorage.setItem('holdCatalog', '1')
    sessionStorage.setItem('testPreference', JSON.stringify({ agent: 'pi', model: 'reasoner', reasoningEffort: 'high' }))
  })
  await click(page, 'loc=role:button[name="新对话"]')
  await page.waitForFunction(() => !!window.releaseCatalog)
  assert.equal(await page.evaluate(() => !!document.querySelector('button.model-trigger')), false)
  await page.evaluate(() => { sessionStorage.removeItem('holdCatalog'); window.releaseCatalog() })
  await selected('reasoner', '高强度')
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('alpha.manager.models')).defaultModel), 'obsolete')
  await page.reload()
  await selected('reasoner', '高强度')
  await click(page, '.workspace-choice[title="/model-test-workspace"]')
  await page.waitForSelector('.workspace-choice[title="/model-test-workspace"][aria-pressed="true"]')
  await click(page, 'loc=role:button[name="新对话"]')
  await selected('reasoner', '高强度')
  await page.fill('[aria-label="消息"]', '工作区草稿')
  await click(page, trigger + ':not(:disabled)')
  await click(page, '.model-levels label:has(input[value="medium"])')
  await click(page, 'dialog button[aria-label="关闭"]')
  await click(page, '.workspace-row:first-child .workspace-choice')
  await click(page, trigger + ':not(:disabled)')
  await click(page, '.model-levels label:has(input[value="low"])')
  await click(page, 'dialog button[aria-label="关闭"]')
  await click(page, '.workspace-choice[title="/model-test-workspace"]')
  await selected('reasoner', '中强度')
  await page.waitForFunction(() => document.querySelector('[aria-label="消息"]').value === '工作区草稿')
  await page.evaluate(() => sessionStorage.setItem('failWrite', '1'))
  await click(page, trigger + ':not(:disabled)')
  await click(page, '.model-levels label:has(input[value="high"])')
  await click(page, 'dialog button[aria-label="关闭"]')
  await click(page, '[aria-label="发送消息"]:not(:disabled)')
  await page.evaluate(() => window.rejectWrite())
  await page.waitForSelector('loc=role:button[name="重试保存"]')
  assert.equal(await page.evaluate(() => JSON.parse(sessionStorage.getItem('testRequests')).length), 2)
  assert.equal(await page.evaluate(() => document.querySelector('[aria-label="消息"]').value), '工作区草稿')
  await click(page, 'loc=role:button[name="重试保存"]')
  await send(page, '工作区草稿')
  assert.equal(await page.evaluate(() => JSON.parse(sessionStorage.getItem('testRequests')).at(-1).modelChoice.reasoningEffort), 'high')
  await page.evaluate(() => sessionStorage.setItem('retired', '1'))
  await page.reload()
  await selected('basic')
}, mockModels)
