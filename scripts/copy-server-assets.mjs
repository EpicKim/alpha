import { copyFile, mkdir } from 'node:fs/promises'

await mkdir('output/desktop-server', { recursive: true })
await copyFile('server/cua-worker.mjs', 'output/desktop-server/cua-worker.mjs')
