import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, realpath, rm, symlink, truncate, writeFile } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import PreviewCode from '../src/PreviewCode'
import { serveDist } from './http'
import { filePreviewRequest } from './file-preview'

test('script previews highlight shell shebangs and PowerShell while keeping the original lines', () => {
  for (const [name, text] of [
    ['start', '#!/bin/bash\n  echo "$HOME" >&2\n'],
    ['run', '#!/usr/bin/env bash\n  echo $HOME\n'],
    ['launch', '#!/usr/bin/env -S bash -eu\n  echo $HOME\n'],
    ['start.ps1', 'function Start-App {\r\n  Write-Host "$PSScriptRoot"\r\n}\r\n'],
  ]) {
    const html = renderToStaticMarkup(createElement(PreviewCode, { name, text, targetIndex: 1 }))
    assert.match(html, /<mark>[^\n]*hljs-variable[^\n]*<\/mark>/, name)
    assert.equal(html.replace(/<[^>]*>/g, ''), renderToStaticMarkup(text), name)
  }
})

test('script highlighting leaves PostScript and plain text alone', () => {
  for (const [name, text] of [
    ['print.ps', '%!PS-Adobe-3.0\n(Hello) show'],
    ['notes.txt', '#!/bin/bash\necho $HOME'],
    ['notes', 'Example:\n#!/bin/bash\necho $HOME'],
  ]) {
    const html = renderToStaticMarkup(createElement(PreviewCode, { name, text, targetIndex: -1 }))
    assert.doesNotMatch(html, /hljs-/, name)
  }
})

test('chat links open directories only on explicit clicks and keep file previews inline', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'alpha-link-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const workspace = join(root, 'project')
  const downloads = join(root, 'Downloads', '213092')
  await mkdir(downloads, { recursive: true })
  await mkdir(workspace)
  await mkdir(join(workspace, '章节 1'))
  await writeFile(join(workspace, 'notes'), 'hello')
  await symlink(downloads, join(workspace, 'outside'), process.platform === 'win32' ? 'junction' : 'dir')
  const opened: string[] = []
  const server = createServer((req, res) => void filePreviewRequest(req, res, () => workspace, async path => {
    opened.push(path)
    if (path === workspace) throw new Error('Finder failed')
  }))
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())))
  const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/file-preview.json'
  const click = (path: string, site = 'same-origin') => fetch(url, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': site },
    body: JSON.stringify({ chat: 'chat', path, openDirectory: true }),
  })
  assert.deepEqual(await (await click(downloads)).json(), { opened: true })
  assert.deepEqual(await (await click(encodeURIComponent('章节 1'))).json(), { opened: true })
  assert.deepEqual(await (await click('notes')).json(), { text: 'hello' })
  assert.equal((await click('outside')).status, 403)
  assert.equal((await click(downloads, 'cross-site')).status, 403)
  assert.equal((await click('missing')).status, 404)
  const failure = await click(workspace)
  assert.equal(failure.status, 500)
  assert.deepEqual(await failure.json(), { error: '无法在 Finder 中打开文件夹。' })
  assert.deepEqual(opened, [downloads, join(workspace, '章节 1'), workspace])
})

test('file previews resolve workspace text and reject cross-site, binary and oversized reads', async t => {
  const workspace = await mkdtemp(join(tmpdir(), 'alpha-preview-'))
  t.after(() => rm(workspace, { recursive: true, force: true }))
  const name = '笔记#1.txt'
  await writeFile(join(workspace, name), '第一行\n第二行')
  await writeFile(join(workspace, 'binary'), Buffer.from([0, 255]))
  await writeFile(join(workspace, 'large'), Buffer.alloc(1024 * 1024 + 1))

  const route = '/file-preview.json'
  const server = createServer((req, res) => void serveDist(route, req, res, workspace))
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())))
  const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + route
  const preview = (path: string, site = 'same-origin', line?: number) => fetch(url, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': site },
    body: JSON.stringify({ workspace, path, line }),
  })

  assert.deepEqual(await (await preview(encodeURIComponent(name))).json(), { text: '第一行\n第二行' })
  assert.equal((await preview(name, 'cross-site')).status, 403)
  assert.equal((await preview(workspace)).status, 415)
  assert.equal((await preview('binary')).status, 415)
  const full = await preview('large')
  assert.equal(full.status, 413)
  assert.deepEqual(await full.json(), { error: '???? 1 MiB??????' })
  await truncate(join(workspace, 'large'), 16 * 1024 * 1024 + 1)
  const oversized = await preview('large', 'same-origin', 1)
  assert.equal(oversized.status, 413)
  assert.deepEqual(await oversized.json(), { error: '???? 16 MiB??????' })
  assert.equal((await preview(name, 'same-origin', 2)).status, 200)
  const outside = await preview(name, 'same-origin', 3)
  assert.equal(outside.status, 416)
  assert.deepEqual(await outside.json(), { error: '??????????' })
  assert.equal((await preview('missing.txt')).status, 404)
  const prefix = 'x'.repeat(1024 * 1024 + 4) + '\n'
  const lines = Array.from({ length: 35 }, (_, i) => `行 ${i + 2}`)
  await writeFile(join(workspace, 'excerpt'), prefix + lines.join('\n'))
  const excerpt = (line: number) => preview('excerpt', 'same-origin', line)
  assert.deepEqual(await (await excerpt(20)).json(), { firstLine: 10, text: lines.slice(8, 29).join('\n') })
  assert.equal((await excerpt(1)).status, 413)
  assert.equal((await excerpt(37)).status, 416)
})
