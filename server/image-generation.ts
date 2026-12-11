import { randomUUID } from 'node:crypto'
import { mkdir, open, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { Type } from '@mariozechner/pi-ai'
import { imageSize } from 'image-size'
import { codexImageGateway, readCatalog } from './agents-config.js'
import { currentImageRoute, canOfferImageTool } from './image-route.js'
import { drawCodexImage } from './codex-image.js'
import { workspacePath } from './agents-tools.js'
import type { PromptTool } from './tool-prompt.js'

const parameters = Type.Object({
  prompt: Type.String({ minLength: 1 }),
  reference: Type.Optional(Type.String({ description: 'Local image path for editing.' })),
}, { additionalProperties: false })
const maxBytes = 32 * 1024 * 1024

function format(bytes: Buffer) {
  const { type } = imageSize(bytes)
  if (type !== 'png' && type !== 'jpg' && type !== 'webp') throw new Error('仅支持 PNG、JPEG 和 WebP 图片。')
  return type
}

export const generateImageDescription = 'Generate an image or edit a local reference using the configured Alpha image model. Return the Markdown image in your reply.'

export async function imageTools(cwd: string): Promise<PromptTool<typeof parameters>[]> {
  if (!canOfferImageTool(await readCatalog())) return []
  return [{
    name: 'generate_image', label: '生成图片', parameters,
    description: generateImageDescription,
    async execute(_id, { prompt, reference }, turnSignal) {
      const timeout = AbortSignal.timeout(600_000)
      const signal = turnSignal ? AbortSignal.any([timeout, turnSignal]) : timeout
      const catalog = await readCatalog()
      const route = await currentImageRoute(catalog)
      if (!route) throw new Error('没有可用的生图模型，请在供应商设置中选择。')
      const provider = catalog.configs.find(p => p.source === (route.source === 'codex-image' ? 'codex' : route.source))
      if (!provider) throw new Error('生图供应商已移除。')
      const { model } = route
      let input: { bytes: Buffer; mime: string; ext: string } | undefined
      if (reference) {
        const path = await workspacePath(cwd, reference, 'read_file', signal)
        const file = await open(path, 'r')
        try {
          const stat = await file.stat()
          if (!stat.isFile() || stat.size > maxBytes) throw new Error('参考图须为 32 MiB 以内的文件。')
          const bytes = await file.readFile({ signal })
          const ext = format(bytes)
          input = { bytes, ext, mime: 'image/' + (ext === 'jpg' ? 'jpeg' : ext) }
        } finally { await file.close() }
      }
      const connection = route.source === 'codex-image' ? await codexImageGateway(catalog)
        : 'key' in provider ? { key: provider.key, baseUrl: provider.model.baseUrl, headers: provider.model.headers } : undefined
      let bytes: Buffer
      if (route.source === 'codex') bytes = await drawCodexImage(prompt, input, signal)
      else if (connection) bytes = await drawApiImage(connection.baseUrl, connection.key, model, prompt, input, signal, connection.headers)
      else throw new Error('生图供应商缺少 API Key。')
      const path = `generated-images/${randomUUID()}.${format(bytes)}`
      const target = await workspacePath(cwd, path, 'write_file', signal)
      await mkdir(dirname(target), { recursive: true })
      await writeFile(target, bytes, { flag: 'wx', mode: 0o600 })
      return { content: [{ type: 'text', text: `${provider.name ?? 'Codex'} / ${model}\n![生成图片](${path})` }], details: { resultSummary: `已生成图片 · ${model}`, imagePath: target } }
    },
  }]
}

async function drawApiImage(baseUrl: string, key: string, model: string, prompt: string,
  reference: { bytes: Buffer; mime: string; ext: string } | undefined, signal: AbortSignal, extraHeaders?: Record<string, string>) {
  const headers = new Headers({ Authorization: `Bearer ${key}`, ...extraHeaders })
  let body: BodyInit
  if (reference) {
    const form = new FormData()
    form.set('model', model)
    form.set('prompt', prompt)
    form.set('image', new Blob([new Uint8Array(reference.bytes)], { type: reference.mime }), 'reference.' + reference.ext)
    body = form
  } else {
    headers.set('Content-Type', 'application/json')
    body = JSON.stringify({ model, prompt, n: 1 })
  }
  const endpoint = baseUrl.replace(/\/+$/, '') + '/images/' + (reference ? 'edits' : 'generations')
  const response = await fetch(endpoint, { method: 'POST', headers, body, signal, redirect: 'error' })
  if (!response.ok || !response.body) {
    await response.body?.cancel()
    throw new Error(`生图供应商返回 HTTP ${response.status}，请检查模型、密钥及 Images API 支持。`)
  }
  const chunks: Uint8Array[] = []
  let length = 0
  const reader = response.body.getReader()
  while (true) {
    const { value: chunk, done } = await reader.read()
    if (done) break
    length += chunk.byteLength
    if (length > maxBytes * 4 / 3 + 65536) {
      await reader.cancel()
      throw new Error('生图响应超过大小限制。')
    }
    chunks.push(chunk)
  }
  const encoded = JSON.parse(Buffer.concat(chunks).toString('utf8')).data?.[0]?.b64_json
  if (typeof encoded !== 'string' || !encoded.length) throw new Error('生图接口须返回 data[0].b64_json。')
  return Buffer.from(encoded, 'base64')
}
