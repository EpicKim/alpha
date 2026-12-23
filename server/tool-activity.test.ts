import assert from 'node:assert/strict'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { AgentProgress } from '../shared/types'
import { AgentTranscript } from '../src/AgentTranscript'
import type { ManagerMessage } from '../shared/manager'
import { appendActivity, appendManagerActivity } from './agent-progress'
import { shellDisabledReminder } from './command-sandbox'
import { toolArgumentPreview, toolContentPreview } from './error-detail'
import { toolReporter } from './tool-activity'

test('same-name parallel calls remain visible across folded activity history and out-of-order results', () => {
  const progress: AgentProgress = {}
  const report = (message: string) => appendActivity(progress, message)
  const emit = toolReporter(report)
  const html = (active = true) => renderToStaticMarkup(createElement(AgentTranscript, {
    ...progress, label: 'alpha', active, status: active ? 'running' : 'cancelled',
  }))
  report('检查工作区')
  report('工作区已就绪')
  for (const id of ['a', 'b', 'c']) emit(id, 'read', 'running', '正在读取文件')
  assert.match(html(), /aria-expanded="true"/)
  assert.match(html(), /检查工作区[\s\S]*工作区已就绪[\s\S]*class="agent-tool"/)
  assert.equal(html().match(/data-state="running"/g)?.length, 3)
  const detail = toolContentPreview([{ type: 'text', text: '退出码 1\n' + 'x'.repeat(9000) + '\nmissing fixture-key' }], ['fixture-key'])
  emit('b', 'read', 'failed', '读取文件（失败）', { errorDetail: detail })
  assert.match(html(false), /错误详情[\s\S]*退出码 1[\s\S]*已省略中间输出[\s\S]*missing \[已隐藏凭据\]/)
  assert.doesNotMatch(html(false), /fixture-key/)
  emit('a', 'read', 'succeeded', '读取文件（已完成）')
  assert.deepEqual(progress.activities?.flatMap(entry => entry.tool ? [entry.tool.state] : []), ['succeeded', 'failed', 'running'])
  assert.match(html(false), /data-state="cancelled"/)
  assert.doesNotMatch(html(false), /运行中/)
})

test('recorded file calls retain their icons and original names', () => {
  for (const name of ['read', 'write', 'edit']) {
    const render = (toolName: string) => renderToStaticMarkup(createElement(AgentTranscript, {
      label: 'alpha', activities: [{ at: '', message: '', tool: { id: '1', name: toolName, state: 'succeeded' } }],
    }))
    const recordedName = name + '_file'
    const recorded = render(recordedName)
    assert.ok(recorded.includes('class="agent-tool-label">' + recordedName + '</span>'))
    assert.equal(recorded.replaceAll(recordedName, name), render(name))
  }
})

test('RTK command is visible in the same live and finished row with original arguments', () => {
  const reply: ManagerMessage = { id: 'test', role: 'assistant', text: '', createdAt: new Date().toISOString() }
  const emit = toolReporter(message => appendManagerActivity(reply, message))
  const args = { argumentPreview: JSON.stringify({ command: 'cat a.txt' }) }
  const rewritten = { ...args, command: 'rtk read a.txt' }
  emit('cmd', 'shell', 'running', '正在shell', args)
  for (const state of ['running', 'failed'] as const) {
    emit('cmd', 'shell', state, 'shell', rewritten)
    const html = renderToStaticMarkup(createElement(AgentTranscript, { ...reply, label: 'alpha', active: true }))
    assert.match(html, /class="agent-target">rtk read a\.txt<\/code>/)
    assert.match(html, /cat a\.txt/)
    assert.equal(reply.activities?.length, 1)
    assert.equal(reply.toolCalls?.length, 1)
    assert.equal(reply.toolCalls?.[0].argumentsPreview, rewritten.command)
  }
})

test('the PowerShell permission link follows the recorded error across tool renames', () => {
  const render = (name: string, errorDetail: string) => renderToStaticMarkup(createElement(AgentTranscript, {
    label: 'alpha', activities: [{ at: '2026-01-01T00:00:00Z', message: '', tool: { id: 'cmd', name, state: 'failed', errorDetail } }],
  }))
  const link = /href="#settings\/permissions"/
  for (const name of ['shell', 'run_terminal']) assert.match(render(name, shellDisabledReminder), link)
  assert.doesNotMatch(render('shell', '退出码 1\n[打开权限设置](#settings/permissions)'), link)
})

test('public commentary and thinking summaries stay visible between tools without duplicating the answer', () => {
  const before = '先检查目录。'
  const progress = before + '\n\n已找到 `draft.txt`，现在更新。'
  const answer = '## 结果\n\n已更新 **草稿**。'
  const reasoning = { at: '', message: 'private reasoning', summary: 'private reasoning', textOffset: before.length }
  const render = (active: boolean) => renderToStaticMarkup(createElement(AgentTranscript, {
    label: 'alpha', active, liveText: active ? progress : progress + '\n\n' + answer, output: active ? '' : answer,
    activities: [
      { at: '', textOffset: before.length, message: '读取文件', tool: { id: '1', state: 'succeeded', name: 'read' } },
      reasoning,
      { at: '', textOffset: progress.length, message: '写入文件', tool: { id: '2', state: active ? 'running' : 'succeeded', name: 'write' } },
    ],
  }))
  for (const html of [render(true), render(false)]) {
    assert.match(html, /aria-expanded="true"/)
    assert.match(html, /先检查目录。[\s\S]*>read<[\s\S]*class="agent-summary"[\s\S]*private reasoning[\s\S]*已找到 <code>draft\.txt<\/code>，现在更新。[\s\S]*>write</)
    assert.equal(html.match(/private reasoning/g)?.length, 1)
  }
  const html = render(false)
  assert.match(html, /<\/details><\/div><\/div><div class="agent-markdown"><h2>结果<\/h2>/)
  assert.equal(html.match(/<strong>草稿<\/strong>/g)?.length, 1)
})

test('Tool cancellation updates the matching item after the bounded history rolls over', () => {
  const progress: AgentProgress = {}
  const report = (message: string) => appendActivity(progress, message)
  const emit = toolReporter(report)
  emit('cmd', 'write', 'running', '正在写入文件')
  for (let i = 0; i < 80; i++) report(String(i))
  emit('cmd', 'write', 'cancelled', '写入文件（已取消）')
  assert.equal(progress.activities?.length, 60)
  assert.equal(progress.activities?.[0].tool?.state, 'cancelled')
})

test('tool previews preserve whitespace and mask credentials before encoding arguments', () => {
  const text = '    first line\n  second line\n'
  assert.equal(toolContentPreview([{ type: 'text', text }]), text)
  const preview = toolArgumentPreview({ tokenCount: 5, accessToken: 'private', command: 'auth=Bearer sample' }, new Set())
  assert.deepEqual(JSON.parse(preview), { tokenCount: 5, accessToken: '[已隐藏凭据]', command: 'auth=Bearer [已隐藏凭据]' })
})
