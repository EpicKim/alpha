import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { gitSnapshot } from './git-changes'
import { gitMediaRequest } from './git-media'
import { HttpError, json } from './http'
import { mediaRequest } from './media'

test('media previews follow each side of the selected diff in a workspace subdirectory', async t => {
  const root = await mkdtemp(join(tmpdir(), 'alpha-git-media-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const workspacePath = join(root, 'sub')
  await mkdir(workspacePath)
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgSign=false', ...args], { cwd: workspacePath })
  const server = createServer(async (req, res) => {
    const url = new URL(req.url!, 'http://localhost')
    try {
      if (url.pathname === '/api/media') await mediaRequest(req, res, url, workspacePath, root)
      else if (url.pathname === '/api/workspaces/git-media') await gitMediaRequest(req, res, url.searchParams)
      else json(res, 404, {})
    } catch (err) { json(res, err instanceof HttpError ? err.status : 500, {}) }
  })
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
  t.after(() => new Promise<void>(done => server.close(() => done())))
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port
  const path = '[图] #100%.svg'
  const file = join(workspacePath, path)
  const svg = (color: string) => '<svg xmlns="http://www.w3.org/2000/svg"><circle r="10" fill="' + color + '"/></svg>\n'
  async function check(group: string, before?: string, after?: string) {
    const diff = (await gitSnapshot({ workspacePath, group, path })).diff
    assert.ok(diff?.patch)
    const sides = Object.entries({ before, after }).filter(([, color]) => color)
    assert.deepEqual(diff.media?.map(image => image.side), sides.map(([side]) => side))
    for (const [index, image] of diff.media!.entries()) {
      const response = await fetch(base + image.url, { headers: { 'Sec-Fetch-Site': 'same-origin' } })
      assert.equal(response.status, 200)
      assert.equal(response.headers.get('content-type'), 'image/svg+xml')
      assert.equal(await response.text(), svg(sides[index][1]!))
    }
  }
  execFileSync('git', ['init', '-q', root])
  await writeFile(file, svg('red'))
  await check('untracked', undefined, 'red')
  git('add', '.')
  await check('staged', undefined, 'red')
  git('commit', '-qm', 'base')
  await writeFile(file, svg('green'))
  git('add', '.')
  await writeFile(file, svg('blue'))
  await check('staged', 'red', 'green')
  await check('unstaged', 'green', 'blue')
  await rm(file)
  await check('unstaged', 'green')
  git('add', '-u')
  await check('staged', 'red')

  const binaryPath = '新增.png'
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j23kAAAAASUVORK5CYII=', 'base64')
  await writeFile(join(workspacePath, binaryPath), png)
  const binary = (await gitSnapshot({ workspacePath, group: 'untracked', path: binaryPath })).diff
  assert.match(binary?.note ?? '', /二进制/)
  const response = await fetch(base + binary!.media![0].url)
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), png)
  for (const [path, kind, mime] of [['sound.mp3', 'audio', 'audio/mpeg'], ['clip.mp4', 'video', 'video/mp4']]) {
    const bytes = Buffer.from([0, 1, 2, 3, 4])
    await writeFile(join(workspacePath, path), bytes)
    git('add', '--', path)
    const diff = (await gitSnapshot({ workspacePath, group: 'staged', path })).diff
    assert.ok(diff?.patch || diff?.note)
    const preview = diff.media?.[0]
    assert.equal(preview?.kind, kind)
    const part = await fetch(base + preview!.url, { headers: { 'Sec-Fetch-Site': 'same-origin', Range: 'bytes=1-3' } })
    assert.equal(part.status, 206)
    assert.equal(part.headers.get('content-type'), mime)
    assert.equal(part.headers.get('content-range'), 'bytes 1-3/5')
    assert.deepEqual(Buffer.from(await part.arrayBuffer()), bytes.subarray(1, 4))
  }
  // The staged LFS version must remain playable even after the working copy changes.
  const bytes = Buffer.from('local media payload')
  const hash = createHash('sha256').update(bytes).digest('hex')
  const cache = join(root, '.git/lfs/objects', hash.slice(0, 2), hash.slice(2, 4))
  const pathLfs = 'recording.mp3'
  await writeFile(join(workspacePath, pathLfs), `version https://git-lfs.github.com/spec/v1\noid sha256:${hash}\nsize ${bytes.length}\n`)
  git('add', '--', pathLfs)
  await writeFile(join(workspacePath, pathLfs), 'new working version')
  const staged = (await gitSnapshot({ workspacePath, group: 'staged', path: pathLfs })).diff!.media![0]
  const url = base + staged.url
  const headers = { 'Sec-Fetch-Site': 'same-origin' }
  assert.equal((await fetch(url, { headers })).status, 404)
  await mkdir(cache, { recursive: true })
  await writeFile(join(cache, hash), bytes)
  const head = await fetch(url, { method: 'HEAD', headers })
  assert.equal(head.status, 200)
  assert.equal(head.headers.get('content-length'), String(bytes.length))
  const range = await fetch(url, { headers: { ...headers, Range: 'bytes=-7' } })
  assert.equal(range.status, 206)
  assert.equal(await range.text(), 'payload')
  assert.equal((await fetch(url, { headers: { ...headers, Range: 'bytes=100-' } })).status, 416)
  assert.equal((await fetch(url, { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403)
  git('add', '--', pathLfs)
  assert.equal((await fetch(url, { headers })).status, 404)

})
