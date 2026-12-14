import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rm, symlink, truncate, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { mediaKind, mediaLimits } from '../shared/media'
import { HttpError, json } from './http'
import { mediaRequest, resolveMediaPath } from './media'

const png = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(60, 7)])
const clip = Buffer.from(Array.from({ length: 4096 }, (_, index) => index % 251))
// Browsers stamp Sec-Fetch-Site on every subresource request; Node does not, which is the anonymous case.
const sameOrigin = { headers: { 'Sec-Fetch-Site': 'same-origin' } }

async function fixture(t: test.TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'alpha-media-')))
  const workspace = join(root, 'project')
  await mkdir(join(workspace, 'outputs'), { recursive: true })
  await writeFile(join(workspace, 'outputs', 'shot.png'), png)
  await writeFile(join(workspace, 'outputs', 'clip.mp4'), clip)
  await writeFile(join(workspace, 'notes.txt'), 'plain text')
  await writeFile(join(root, 'outside.png'), png)
  t.after(() => rm(root, { recursive: true, force: true }))
  const server = createServer(async (req, res) => {
    try {
      await mediaRequest(req, res, new URL(req.url ?? '/', 'http://127.0.0.1'), workspace, workspace)
    } catch (err) {
      json(res, err instanceof HttpError ? err.status : 500, { error: (err as Error).message })
    }
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())))
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/media?path=`
  return { root, workspace, base }
}

test('classifies media by extension and ignores query strings', () => {
  assert.equal(mediaKind('outputs/shot.png'), 'image')
  assert.equal(mediaKind('C:\\work\\clip.MP4?v=2'), 'video')
  assert.equal(mediaKind('voice.wav#t=3'), 'audio')
  assert.equal(mediaKind('notes.txt'), undefined)
  assert.equal(mediaKind('archive.png.zip'), undefined)
  assert.equal(mediaKind('image.__proto__'), undefined)
  assert.equal(mediaKind('image.constructor'), undefined)
  assert.equal(mediaKind('outputs/%E5%9B%BE%23one%2Epng?v=2'), 'image')
  assert.equal(mediaKind('file:///C:/work/clip%2Emp4'), 'video')
  assert.equal(mediaKind('100%.png'), 'image')
})

test('streams a workspace image relative to the conversation workspace', async t => {
  const { base } = await fixture(t)
  const response = await fetch(base + encodeURIComponent('outputs/shot.png'))
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('content-type'), 'image/png')
  assert.equal(response.headers.get('content-length'), String(png.length))
  assert.equal(Buffer.from(await response.arrayBuffer()).equals(png), true)
})

test('serves byte ranges so audio and video can seek', async t => {
  const { base } = await fixture(t)
  const response = await fetch(base + encodeURIComponent('outputs/clip.mp4'), { headers: { Range: 'bytes=100-199' } })
  assert.equal(response.status, 206)
  assert.equal(response.headers.get('content-range'), 'bytes 100-199/' + clip.length)
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), clip.subarray(100, 200))
  const open = await fetch(base + encodeURIComponent('outputs/clip.mp4'), { headers: { Range: 'bytes=4000-' } })
  assert.equal(open.status, 206)
  assert.equal((await open.arrayBuffer()).byteLength, 96)
  const invalid = await fetch(base + encodeURIComponent('outputs/clip.mp4'), { headers: { Range: 'bytes=99999-' } })
  assert.equal(invalid.status, 416)
})

test('answers HEAD with headers only', async t => {
  const { base } = await fixture(t)
  const response = await fetch(base + encodeURIComponent('outputs/clip.mp4'), { method: 'HEAD' })
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('content-length'), String(clip.length))
  assert.equal((await response.arrayBuffer()).byteLength, 0)
})

test('rejects escapes from the workspace, unknown types and missing files', async t => {
  const { base, root } = await fixture(t)
  assert.equal((await fetch(base + encodeURIComponent('../outside.png'))).status, 403)
  assert.equal((await fetch(base + encodeURIComponent('outputs/../outside.png'))).status, 403)
  assert.equal((await fetch(base + encodeURIComponent(join(root, 'outside.png')))).status, 403)
  assert.equal((await fetch(base + encodeURIComponent(join(root, 'outside.png')), sameOrigin)).status, 200)
  assert.equal((await fetch(base + encodeURIComponent('notes.txt'))).status, 415)
  await mkdir(join(root, 'folder.png'))
  assert.equal((await fetch(base + encodeURIComponent('folder.png'))).status, 404)
  assert.equal((await fetch(base + encodeURIComponent('outputs/missing.png'))).status, 404)
  assert.equal((await fetch(base.split('?')[0])).status, 400)
})

test('serves absolute paths outside the workspace like the Codex chat viewer', async t => {
  const { root, workspace, base } = await fixture(t)
  const inside = await fetch(base + encodeURIComponent(pathToFileURL(join(workspace, 'outputs', 'shot.png')).href))
  assert.equal(inside.status, 200)
  assert.equal(Buffer.from(await inside.arrayBuffer()).equals(png), true)
  for (const path of [join(root, 'outside.png'), pathToFileURL(join(root, 'outside.png')).href]) {
    const outside = await fetch(base + encodeURIComponent(path), sameOrigin)
    assert.equal(outside.status, 200, path)
    assert.equal(outside.headers.get('content-type'), 'image/png')
    assert.equal(outside.headers.get('cross-origin-resource-policy'), 'same-origin')
    assert.deepEqual(Buffer.from(await outside.arrayBuffer()), png)
    // Anonymous clients and other sites never receive the bytes.
    assert.equal((await fetch(base + encodeURIComponent(path))).status, 403, path)
    for (const site of ['cross-site', 'same-site']) {
      const hostile = await fetch(base + encodeURIComponent(path), { headers: { 'Sec-Fetch-Site': site } })
      assert.equal(hostile.status, 403, path + ' ' + site)
    }
    const navigation = await fetch(base + encodeURIComponent(path), { headers: { 'Sec-Fetch-Site': 'none' } })
    assert.equal(navigation.status, 200, path)
  }
  // Files inside the workspace keep working without fetch metadata, as before.
  assert.equal((await fetch(base + encodeURIComponent('outputs/shot.png'))).status, 200)
})

test('handles suffix, clamped, huge and unsatisfiable ranges', async t => {
  const { base, workspace } = await fixture(t)
  const url = base + encodeURIComponent('outputs/clip.mp4')
  for (const [range, start, end] of [
    ['bytes=-100', 3996, 4095], ['bytes=-99999', 0, 4095],
    ['bytes=4000-99999', 4000, 4095], ['bytes=0-0', 0, 0],
    ['bytes=-999999999999999999999999999', 0, 4095],
    ['bytes=1-999999999999999999999999999', 1, 4095],
  ] as const) {
    const response = await fetch(url, { headers: { Range: range } })
    assert.equal(response.status, 206, range)
    assert.equal(response.headers.get('content-range'), `bytes ${start}-${end}/${clip.length}`)
    assert.equal(response.headers.get('content-length'), String(end - start + 1))
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), clip.subarray(start, end + 1))
  }
  for (const range of ['bytes=-0', 'bytes=4096-', 'bytes=999999999999999999999999999-']) {
    const response = await fetch(url, { headers: { Range: range } })
    assert.equal(response.status, 416, range)
    assert.equal(response.headers.get('content-range'), 'bytes */4096')
    assert.equal((await response.arrayBuffer()).byteLength, 0)
  }
  await writeFile(join(workspace, 'empty.mp4'), '')
  const emptyUrl = base + encodeURIComponent('empty.mp4')
  const empty = await fetch(emptyUrl)
  assert.equal(empty.status, 200)
  assert.equal(empty.headers.get('content-length'), '0')
  assert.equal((await empty.arrayBuffer()).byteLength, 0)
  const ranged = await fetch(emptyUrl, { headers: { Range: 'bytes=0-' } })
  assert.equal(ranged.status, 416)
  assert.equal(ranged.headers.get('content-range'), 'bytes */0')
})

test('ignores unsupported ranges, HEAD ranges and unmatched If-Range', async t => {
  const { base } = await fixture(t)
  const url = base + encodeURIComponent('outputs/clip.mp4')
  for (const range of ['items=0-1', 'bytes=0-1,4-5', 'bytes=-', 'bytes=4-2', 'bytes=nope']) {
    const response = await fetch(url, { headers: { Range: range } })
    assert.equal(response.status, 200, range)
    assert.equal(response.headers.get('content-range'), null)
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), clip)
  }
  const head = await fetch(url, { method: 'HEAD', headers: { Range: 'bytes=99999-' } })
  assert.equal(head.status, 200)
  assert.equal(head.headers.get('content-length'), String(clip.length))
  assert.equal(head.headers.get('content-range'), null)
  assert.equal((await head.arrayBuffer()).byteLength, 0)
  const conditional = await fetch(url, { headers: { Range: 'bytes=0-1', 'If-Range': '"old"' } })
  assert.equal(conditional.status, 200)
  assert.deepEqual(Buffer.from(await conditional.arrayBuffer()), clip)
})

test('serves encoded names once, preserving literal percent signs and hashes', async t => {
  const { base, workspace } = await fixture(t)
  for (const name of ['图 像#1.png', '100%.png', 'literal%23.png', 'literal%2523.png']) {
    await writeFile(join(workspace, 'outputs', name), png)
    for (const path of [join('outputs', name), pathToFileURL(join(workspace, 'outputs', name)).href]) {
      const response = await fetch(base + encodeURIComponent(path))
      assert.equal(response.status, 200, path)
      assert.equal(response.headers.get('content-type'), 'image/png')
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), png)
    }
  }
  const encoded = await fetch(base + encodeURIComponent('outputs/' + encodeURIComponent('图 像#1.png')))
  assert.equal(encoded.status, 200)
  assert.deepEqual(Buffer.from(await encoded.arrayBuffer()), png)
  await writeFile(join(workspace, 'outputs', 'literal#.png'), clip)
  const literal = await fetch(base + encodeURIComponent('outputs/literal%23.png'))
  assert.deepEqual(Buffer.from(await literal.arrayBuffer()), png)
  await writeFile(join(workspace, 'disguised.png#note.txt'), 'not an image')
  assert.equal((await fetch(base + encodeURIComponent('disguised.png#note.txt'))).status, 415)
})

test('rejects encoded traversal, sibling prefixes and invalid paths', async t => {
  const { base, root, workspace } = await fixture(t)
  const sibling = join(root, 'project-other')
  await mkdir(sibling)
  await writeFile(join(sibling, 'outside.png'), png)
  await symlink(sibling, join(workspace, 'linked'), process.platform === 'win32' ? 'junction' : 'dir')
  for (const path of ['../outside.png', '%2e%2e%2foutside.png', 'linked/../outside.png']) {
    assert.equal((await fetch(base + encodeURIComponent(path))).status, 403, path)
  }
  // Absolute paths and real directories are served wherever they live, but only to the app itself.
  for (const path of [join(sibling, 'outside.png'), 'linked/outside.png']) {
    assert.equal((await fetch(base + encodeURIComponent(path), sameOrigin)).status, 200, path)
    assert.equal((await fetch(base + encodeURIComponent(path))).status, 403, path)
  }
  for (const path of ['bad\0.png', 'bad%00.png', 'file:///bad%00.png', 'file:///bad%ZZ.png']) {
    assert.equal((await fetch(base + encodeURIComponent(path))).status, 400, path)
  }
  for (const path of ['file.constructor', 'file.__proto__', 'file.toString']) {
    await writeFile(join(workspace, path), png)
    assert.equal((await fetch(base + encodeURIComponent(path))).status, 415, path)
  }
  assert.equal((await fetch(base + encodeURIComponent('outputs'))).status, 404)
  assert.equal((await fetch(base + encodeURIComponent('outputs/shot.png'), { method: 'POST' })).status, 405)
  if (process.platform === 'win32') {
    assert.equal((await fetch(base + encodeURIComponent('outputs/shot.png:stream.png'))).status, 400)
  }
})

test('resolves workspace before project and enforces the whole file size limit', async t => {
  const { root, workspace } = await fixture(t)
  await writeFile(join(root, 'fallback.png'), png)
  assert.equal((await resolveMediaPath('fallback.png', [workspace, root])).path, join(root, 'fallback.png'))
  await writeFile(join(workspace, 'fallback.png'), clip)
  assert.equal((await resolveMediaPath('fallback.png', [workspace, root])).size, clip.length)
  const large = join(workspace, 'large.mp4')
  await writeFile(large, '')
  await truncate(large, mediaLimits.bytes + 1)
  await assert.rejects(resolveMediaPath(large, [workspace]), (error: unknown) => error instanceof HttpError && error.status === 413)
})
