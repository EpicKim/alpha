import React from 'react'
import { createRoot } from 'react-dom/client'
import { ManagerSettingsPage } from '../src/ManagerSettingsPage'
import { ManagerGitPanel } from '../src/ManagerGitPanel'
import { mockPreferences } from './preference-fixture'

// Exercise the real components with a disposable repository response and count actions.
const snapshot = {
  entries: [
    { group: 'staged', status: 'M', path: 'example.txt' },
    { group: 'unstaged', status: 'M', path: 'example.txt' },
    { group: 'untracked', status: '?', path: 'new.txt' },
  ],
  branch: 'main', ahead: 1,
}
let generations = 0
const turns = []
window.fetch = async (url, init) => {
  if (url === '/api/workspaces/git-changes') {
    const { action, submodule } = JSON.parse(init.body)
    if (action === 'commit') throw Error('提交应追加会话轮次')
    if (action === 'message') return Response.json({ ...snapshot, message: `说明 ${++generations}` })
    return Response.json({ ...snapshot, submodules: submodule ? undefined : ['kalimdor'] })
  }
  if (url === '/api/mcp' || url === '/api/workflows') return Response.json([])
  throw Error(`意外请求 ${url}`)
}
await mockPreferences()
createRoot(document.querySelector('#root')).render(<><ManagerSettingsPage /><ManagerGitPanel workspacePath="fixture" session={{ available: true, commit: async (text, repository) => turns.push({ text, repository }) }} /></>)
const find = selector => document.querySelector(selector)
async function wait(check, description) {
  for (let i = 0; i < 100; i++) {
    if (check()) return
    await new Promise(resolve => setTimeout(resolve, 30))
  }
  throw Error(description)
}
async function run() {
  await wait(() => find('.mgr-git > button'), 'Git 面板未就绪')
  find('.mgr-git > button[aria-expanded="false"]')?.click()
  await wait(() => find('.git-primary'), 'Git 面板未就绪')
  const groups = Array.from(document.querySelector('.git-repository').querySelectorAll('.git-files section'), section => section.dataset.group)
  if (groups.join() !== 'unstaged,untracked,staged') throw Error('工作区改动应排在已暂存之前')
  if (find('.git-primary').textContent !== '提交') throw Error('有改动时应优先显示提交')
  find('[aria-controls="commit-settings"]').click()
  const push = find('[aria-label="提交后自动推送"]')
  for (const expected of ['提交', '提交并且push', '提交']) {
    const before = turns.length
    const child = before !== 0
    const button = find(child ? '[aria-label="kalimdor"] .git-primary' : '.git-primary')
    if (!button || button.disabled) throw Error('提交按钮不可用')
    button.click()
    await wait(() => turns.length === before + 1 && !find('.git-primary').disabled, '单击提交应追加一轮')
    if (turns.at(-1).text !== expected || turns.at(-1).repository !== (child ? 'fixture/kalimdor' : undefined) || generations || find('[aria-label="提交说明"]')) throw Error('提交入口未直接发送所选命令')
    const previous = push.getAttribute('aria-checked')
    push.click()
    await wait(() => push.getAttribute('aria-checked') !== previous, '推送设置未切换')
  }
  find('#result').textContent = 'PASS · 主仓库与子模块提交，目标仓库，自动推送开关，两种短消息'
}
run().catch(error => { find('#result').textContent = `FAIL · ${error.message}` })
