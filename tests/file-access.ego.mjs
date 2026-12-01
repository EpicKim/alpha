// Start node tests/file-access-fixture.mjs on port 5566.
import { base, click, fixture, scenario, send } from './ego-ui.mjs'

const { provider } = await fixture('file-access')
const { cwd, target } = await (await fetch(provider + '/fixture')).json()
await scenario('file access', async page => {
  await page.goto(base + '/#/manager')
  await click(page, 'loc=role:button[name="新对话"]')
  await click(page, '.workspace-trigger')
  await click(page, 'loc=role:button[name="添加工作区"]')
  await page.waitForSelector('[aria-label="文件夹路径"]:enabled')
  await page.fill('[aria-label="文件夹路径"]', cwd)
  await click(page, 'loc=role:button[name="选择此文件夹"]')
  await page.waitForSelector('.workspace-trigger[title=' + JSON.stringify(cwd) + ']')
  for (const [index, choice, marker] of [
    ['一', '允许一次', 'outside-marker'], ['二', '拒绝', '用户已拒绝'], ['三', '总是允许', 'outside-marker'],
    ['四', '', 'outside-marker'], ['五', '', 'inside-marker'],
  ]) {
    const text = index === '五' ? '读取当前目录里的文件' : '第' + index + '次读取 ' + target
    await send(page, text)
    if (choice) {
      await page.waitForFunction(path => document.querySelector('dialog[open] code')?.textContent === path, target)
      await click(page, 'loc=role:button[name="' + choice + '"]')
    }
    await page.waitForFunction(({ text, marker }) => {
      const messages = [...document.querySelectorAll('[role=log] article')]
      const last = messages.at(-1), previous = messages.at(-2)
      return previous?.innerText.includes(text) && last?.classList.contains('mgr-assistant') && last.innerText.includes(marker)
    }, { text, marker }, { timeout: 30000 })
  }
})
