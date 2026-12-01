import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { detectEgo } from './ego-dependency'
import { readInstallGuide } from './ego-install-guide'

test('bootstrap reads the fixed GitHub installation guide', async () => {
  const guide = await readInstallGuide(AbortSignal.timeout(5000), async url => {
    assert.equal(url, 'https://api.github.com/repos/citrolabs/ego-lite/contents/skills/ego-browser/references/install.md')
    return new Response('macOS\n```sh\nprintf guide-ok\n```\nWindows\n```powershell\nWrite-Output guide-ok\n```')
  })
  assert.match(guide, /printf guide-ok/)
})

test('probes onboarding, operational CLI, and configuration failures', { skip: process.platform === 'win32' }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'alpha-ego-probe-'))
  const cli = join(dir, 'ego-browser')
  const previous = process.env.ALPHA_EGO_BROWSER
  t.after(async () => {
    if (previous === undefined) delete process.env.ALPHA_EGO_BROWSER
    else process.env.ALPHA_EGO_BROWSER = previous
    await rm(dir, { recursive: true, force: true })
  })
  process.env.ALPHA_EGO_BROWSER = cli
  assert.equal((await detectEgo()).state, 'error')
  await writeFile(cli, '#!/bin/sh\necho "complete the onboarding process" >&2\nexit 1\n', { mode: 0o755 })
  assert.equal((await detectEgo()).state, 'setup')
  await writeFile(cli, `#!/bin/sh\necho 'ALPHA_EGO_RESULT []'\n`)
  assert.equal((await detectEgo()).state, 'ready')
})
