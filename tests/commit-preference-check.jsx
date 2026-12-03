import React from 'react'
import { createRoot } from 'react-dom/client'
import { ManagerSettingsPage } from '../src/ManagerSettingsPage'
import { ManagerGitPanel } from '../src/ManagerGitPanel'
import { mockPreferences } from './preference-fixture'

// Exercise the real components with a disposable repository response and count actions.
const key = 'alpha.manager.autoGenerateCommitMessage'
const resume = 'alpha.test.commitPreference'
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
    const { action } = JSON.parse(init.body)
    if (action === 'commit') throw Error('提交应追加会话轮次')
    if (action === 'message') return Response.json({ ...snapshot, message: `说明 ${++generations}` })
    return Response.json(snapshot)
  }
  if (url === '/api/mcp' || url === '/api/workflows') return Response.json([])
  throw Error(`意外请求 ${url}`)
}
const original = sessionStorage.getItem(resume)
const prefs = JSON.parse(original ?? '{}')
await mockPreferences(prefs, values => sessionStorage.setItem(resume, JSON.stringify(values)))
createRoot(document.querySelector('#root')).render(<><ManagerSettingsPage /><ManagerGitPanel workspacePath="fixture" session={{ available: true, commit: async text => turns.push(text) }} /></>)
const find = selector => document.querySelector(selector)
async function wait(check, description) {
  for (let i = 0; i < 100; i++) {
    if (check()) return
    await new Promise(resolve => setTimeout(resolve, 30))
  }
  throw Error(description)
}
const field = () => find('[aria-label="提交说明"]')
const toggle = () => find('[aria-label="自动生成提交说明"]')
const submit = () => find('.git-primary').click()
async function run() {
  await wait(() => find('.mgr-git > button'), 'Git 面板未就绪')
  find('.mgr-git > button[aria-expanded="false"]')?.click()
  await wait(() => find('.git-primary'), 'Git 面板未就绪')
  const groups = Array.from(document.querySelectorAll('.git-files section'), section => section.dataset.group)
  if (groups.join() !== 'unstaged,untracked,staged') throw Error('工作区改动应排在已暂存之前')
  if (find('.git-primary').textContent !== '提交') throw Error('有改动时应优先显示提交')
  find('[aria-controls="commit-settings"]').click()
  if (original === null) {
    if (toggle().getAttribute('aria-checked') !== 'true') throw Error('默认应开启')
    submit()
    await wait(() => generations === 1 && field()?.value === '说明 1', '默认生成失败')
    toggle().click()
    await wait(() => prefs[key] === 'false', '关闭未保存')
    location.reload()
    return
  }
  if (toggle().getAttribute('aria-checked') !== 'false') throw Error('刷新后应关闭')
  submit()
  await wait(() => field() && !field().value && generations === 0, '关闭时仍在生成')
  const input = field()
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(input, '手写说明')
  input.dispatchEvent(new Event('input', { bubbles: true }))
  await wait(() => !find('.git-primary').disabled, '手写说明不可提交')
  submit()
  await wait(() => !field() && turns[0] === '提交' && generations === 0, '关闭后提交失败')
  submit()
  await wait(field, '提交编辑器未打开')
  find('.git-actions div button').click()
  await wait(() => generations === 1 && field()?.value === '说明 1', '手动生成失败')
  submit()
  await wait(() => !field(), '提交后未关闭')
  toggle().click()
  await wait(() => toggle().getAttribute('aria-checked') === 'true', '重新开启失败')
  submit()
  await wait(() => generations === 2 && field()?.value === '说明 2', '重新开启后未生成')
  submit()
  await wait(() => !field(), '确认提交后编辑器未关闭')
  find('[aria-label="生成提交信息后自动提交"]').click()
  find('[aria-label="提交后自动推送"]').click()
  await wait(() => prefs['alpha.manager.autoCommitAfterGenerate'] === 'true' && prefs['alpha.manager.autoPushAfterCommit'] === 'true', '自动提交和推送设置未保存')
  const before = turns.length
  submit()
  await wait(() => turns.length === before + 1 && !field(), '自动提交应追加一轮')
  if (generations !== 2 || turns.at(-1) !== '提交并且push') throw Error('自动生成、提交、推送应在同一轮执行')
  find('#result').textContent = 'PASS · 默认自动生成，关闭并刷新，手写提交零生成请求，手动生成，重新开启后自动生成，单轮自动提交及推送'
}
run().catch(error => { find('#result').textContent = `FAIL · ${error.message}` }).finally(() => {
  if (original === null && prefs[key] === 'false') return
  sessionStorage.removeItem(resume)
})
