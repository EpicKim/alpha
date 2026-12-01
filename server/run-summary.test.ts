import assert from 'node:assert/strict'
import test from 'node:test'
import { runSummaryText } from '../shared/run-summary'
import type { Run, WorkflowSubagentRun } from '../shared/types'

function node(name: string, status: WorkflowSubagentRun['status'], details: Partial<WorkflowSubagentRun> = {}): WorkflowSubagentRun {
  return { subagentId: name, agentAlias: name, agent: 'pi', status, ...details }
}

function run(status: Run['status'], subagents: WorkflowSubagentRun[]): Run {
  return { id: 'r', workflowId: 'w', workflowName: '交付报告', startedAt: '', input: '', status, subagents }
}

test('summarizes historical roles and explicit conclusions while retaining unverified work', () => {
  const summary = runSummaryText(run('succeeded', [
    node('开发', 'succeeded', {
      output: '已新增报告导出。\n```js\nconsole.log("隐藏的代码样例")\n```\n导出文件采用 UTF-8。\n构建和浏览器验收尚未运行。',
    }),
    node('review', 'succeeded', { agentAlias: '终审', output: '阅读完毕。\n**结论**：静态评审通过。' }),
  ]))
  assert.match(summary, /「交付报告」已完成/)
  assert.match(summary, /开发\n已新增报告导出。/)
  assert.match(summary, /构建和浏览器验收尚未运行/)
  assert.match(summary, /终审\n结论：静态评审通过/)
  assert.doesNotMatch(summary, /隐藏的代码样例/)
})

test('distinguishes finished work, failure reasons, cancellation and skipped subagents', () => {
  const subagents = [
    node('需求确认', 'succeeded', { output: '已生成需求清单。' }),
    node('实现', 'failed', { error: '缺少源数据。' }),
    node('验收', 'skipped'),
  ]
  const failed = runSummaryText(run('failed', subagents))
  assert.match(failed, /执行失败。缺少源数据/)
  assert.match(failed, /需求确认\n已生成需求清单/)
  assert.match(failed, /验收已跳过/)
  const cancelled = runSummaryText(run('cancelled', [
    subagents[0], node('复查', 'cancelled', { output: '第一轮发现两个问题。' }),
    node('提交', 'cancelled', { error: '服务中断。' }),
  ]))
  assert.match(cancelled, /「交付报告」已取消/)
  assert.match(cancelled, /取消前的记录\n第一轮发现两个问题/)
  assert.match(cancelled, /提交已取消。服务中断/)
  assert.match(runSummaryText(run('skipped', [])), /已跳过/)
  for (const status of ['running', 'waiting', 'queued'] as const) {
    assert.equal(runSummaryText(run(status, subagents)), '')
  }
})

test('keeps long runs concise and surfaces failures and the final deliverable', () => {
  const subagents = [node('旧步骤', 'failed', { error: '找不到输入文件。' })]
  for (let i = 1; i <= 25; i++) {
    subagents.push(node('步骤' + i, 'succeeded', { output: '已生成产物' + i + '。' + '细节'.repeat(1000) }))
  }
  const summary = runSummaryText(run('failed', subagents))
  assert.ok(summary.length < 1500)
  assert.match(summary, /找不到输入文件/)
  assert.match(summary, /已生成产物25/)
  assert.match(summary, /另有 20 项结果/)
})
