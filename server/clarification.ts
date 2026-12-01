export class InputRequired extends Error {}

export const clarificationMarkers = ['ALPHA_ASK_USER', 'GOAT_ASK_USER']

export function replyQuestion(text: string): string | undefined {
  const reply = text.trim()
  const lineEnd = reply.indexOf('\n')
  const firstLine = lineEnd < 0 ? reply : reply.slice(0, lineEnd).trimEnd()
  if (!clarificationMarkers.includes(firstLine)) return undefined
  const question = lineEnd < 0 ? '' : reply.slice(lineEnd + 1).trim()
  if (!question) throw new Error('Agent 请求补充信息，但没有提供问题。')
  return question
}

export function readSubagentReply(text: string): string {
  const question = replyQuestion(text)
  if (question) throw new InputRequired(question)
  return text
}
