import { workflowSubagentAlias } from './agent-alias'
import type { Run } from './types'

const terminalText = {
  succeeded: '已完成',
  failed: '执行失败',
  cancelled: '已取消',
  skipped: '已跳过',
} as const

function shorten(text: string, limit: number) {
  return text.length <= limit ? text : text.slice(0, limit - 1).trimEnd() + '…'
}

// Quote the agent's own findings. Keep limitations such as "tests were not run"
// alongside a reported delivery, even when they appear near the end of a long report.
function findings(report: string) {
  const sentences: string[] = []
  let fence: string | undefined
  for (const source of report.split('\n')) {
    const line = source.trim()
    const delimiter = /^(`{3,}|~{3,})/.exec(line)?.[1]
    if (delimiter) {
      if (!fence) fence = delimiter
      else if (delimiter.startsWith(fence)) fence = undefined
      continue
    }
    if (fence || !line || line.startsWith('|')) continue
    const plain = line.replace(/^(?:#{1,6}\s+|[-*+]\s+|\d+[.)、]\s*)/, '')
      .replaceAll('**', '').replace(/`([^`]+)`/g, '$1').trim()
    if (/^(?:总结|结论|结果|主要改动|验证|summary|results?|validation)[:：]?$/i.test(plain) ||
      /[:：]$/.test(plain)) continue
    for (const sentence of plain.split(/(?<=[。！？])\s*|(?<=[.!?])\s+/u)) {
      if (sentence) sentences.push(sentence)
    }
  }
  const lead = sentences.find(sentence => /^(?:最终结论|结论|最终结果|总结|conclusion|summary)[:：]\s*\S/i.test(sentence)) ?? sentences[0]
  if (!lead) return ''
  const rest = sentences.filter(sentence => sentence !== lead)
  const caveat = rest.find(sentence => /尚未|仍待|待(?:执行|验证|确认|处理)|未(?:能|运行|执行|验证|通过|完成)|\bnot (?:run|tested|verified)\b/i.test(sentence))
    ?? rest.find(sentence => !/^(?:如果|若|如遇|if\b)/i.test(sentence) &&
      /执行失败|验证失败|测试失败|阻塞|\b(?:failed|blocked|unable)\b/i.test(sentence))
  const conclusion = rest.findLast(sentence => /通过|交付|已(?:完成|生成|验证)|结论|\b(?:passed|delivered|verified|conclusion)\b/i.test(sentence))
  return [...new Set([lead, caveat ?? conclusion ?? rest[0]].filter(Boolean))]
    .map(sentence => shorten(sentence, 135)).join(' ')
}

export function runSummaryText(run: Run): string {
  if (run.status === 'queued' || run.status === 'running' || run.status === 'waiting' || run.status === 'paused') return ''
  if (run.report?.trim()) return run.report.trim()
  const sections = [`「${run.workflowName}」${terminalText[run.status]}。`]
  const subagents = run.subagents.slice().sort((a, b) => (a.startOrder ?? Infinity) - (b.startOrder ?? Infinity))
  const failures = subagents.filter(node => node.status === 'failed')
  const delivered = subagents.filter(node => node.status === 'succeeded' || (node.status === 'cancelled' && node.output))
  const shownFailures = failures.slice(0, 4)
  const shownResults = delivered.slice(-(6 - shownFailures.length))
  for (const node of shownFailures) {
    const error = node.error?.trim()
    sections.push(workflowSubagentAlias(node) + '执行失败。' + (error ? findings(error) || shorten(error, 135) : '未记录错误详情。'))
  }
  for (const node of shownResults) {
    const result = node.output?.trim()
    const outcome = result ? findings(result) || '已返回结果，详见 subagent 输出。' : '已完成，未记录文本结果。'
    sections.push(workflowSubagentAlias(node) + (node.status === 'cancelled' ? '取消前的记录' : '') + '\n' + outcome)
  }
  const omitted = failures.length + delivered.length - shownFailures.length - shownResults.length
  if (omitted > 0) sections.push(`另有 ${omitted} 项结果，可在运行详情中查看。`)
  for (const status of ['cancelled', 'skipped'] as const) {
    const group = subagents.filter(node => node.status === status && !(status === 'cancelled' && node.output))
    if (!group.length) continue
    const names = group.slice(0, 4).map(workflowSubagentAlias).join('、')
    const total = group.length > 4 ? `等 ${group.length} 个 subagent` : ''
    const reason = status === 'cancelled' && group.find(node => node.error)?.error?.trim()
    sections.push(names + total + terminalText[status] + '。' + (reason ? shorten(reason, 135) : ''))
  }
  return sections.join('\n\n')
}
