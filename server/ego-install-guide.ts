const guideUrl = 'https://api.github.com/repos/citrolabs/ego-lite/contents/skills/ego-browser/references/install.md'

export async function readInstallGuide(signal: AbortSignal, request = fetch): Promise<string> {
  const response = await request(guideUrl, { headers: { Accept: 'application/vnd.github.raw+json' }, redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(20000)]) })
  if (!response.ok) throw new Error(`GitHub HTTP ${response.status}`)
  const markdown = await response.text()
  if (!markdown.trim() || markdown.length > 64000) throw new Error('指南为空或过长。')
  return markdown
}
