import { randomUUID } from 'node:crypto'
import { readPiConfig } from './agents-config.js'

const imageEndpoint = 'https://chatgpt.com/backend-api/codex/images/'
const maxImageBytes = 32 * 1024 * 1024
const maxResponseBytes = 4 * Math.ceil(maxImageBytes / 3) + 65536

async function readImage(response: Response, signal: AbortSignal): Promise<Buffer> {
  if (!response.ok || !response.body) {
    await response.body?.cancel().catch(() => {})
    throw new Error(`Codex 生图接口返回 HTTP ${response.status}。`)
  }
  if (Number(response.headers.get('content-length')) > maxResponseBytes) {
    await response.body.cancel().catch(() => {})
    throw new Error('Codex 生图响应超过大小限制。')
  }
  const chunks: Uint8Array[] = []
  const reader = response.body.getReader()
  let length = 0
  try {
    while (true) {
      const { value, done } = await reader.read().catch(() => {
        signal.throwIfAborted()
        throw new Error('读取 Codex 生图响应失败。')
      })
      if (done) break
      length += value.byteLength
      if (length > maxResponseBytes) {
        await reader.cancel().catch(() => {})
        throw new Error('Codex 生图响应超过大小限制。')
      }
      chunks.push(value)
    }
  } finally { reader.releaseLock() }

  let encoded: unknown
  try { encoded = JSON.parse(Buffer.concat(chunks, length).toString('utf8'))?.data?.[0]?.b64_json }
  catch { throw new Error('Codex 生图响应不是有效的 JSON。') }
  if (typeof encoded !== 'string' || !encoded || encoded.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded))
    throw new Error('Codex 生图接口须返回有效的 data[0].b64_json。')
  if (Buffer.byteLength(encoded, 'base64') > maxImageBytes) throw new Error('Codex 返回的图片超过大小限制。')
  return Buffer.from(encoded, 'base64')
}

export async function drawCodexImage(prompt: string, reference: { bytes: Buffer; mime: string } | undefined, signal: AbortSignal): Promise<Buffer> {
  signal.throwIfAborted()
  const config = await readPiConfig('codex')
  if (!config?.accountId) throw new Error('请先导入 Codex 订阅账号。')
  if (reference && reference.bytes.length > maxImageBytes) throw new Error('参考图须为 32 MiB 以内的文件。')
  const body = { model: 'gpt-image-2', prompt, n: 1, ...(reference && {
    images: [{ image_url: `data:${reference.mime};base64,${reference.bytes.toString('base64')}` }],
  }) }
  let response: Response
  try {
    response = await fetch(imageEndpoint + (reference ? 'edits' : 'generations'), {
      method: 'POST', signal, redirect: 'error', body: JSON.stringify(body), headers: {
        Authorization: `Bearer ${config.key}`, 'chatgpt-account-id': config.accountId,
        'OpenAI-Beta': 'responses=experimental', originator: 'codex_cli_rs',
        Accept: 'application/json', 'Content-Type': 'application/json',
        'x-codex-imagegen-request-id': randomUUID(), 'x-codex-image-turn-id': randomUUID(),
      },
    })
  } catch {
    signal.throwIfAborted()
    throw new Error('无法连接 Codex 生图接口。')
  }
  return readImage(response, signal)
}
