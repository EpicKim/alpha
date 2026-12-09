import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { changeRtk, configureRtk, detectRtk, readRtkStatus, rtkCommand } from './rtk'
import { managerTerminal } from './manager-terminal'
import { withFileAccess } from './file-access'
import { activeTerminalDirectories } from './terminal-jobs'
import { Store } from './store'

test('terminal reports the launched RTK command and reaps it if reporting fails', { skip: process.platform === 'win32' }, async t => {
  const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'alpha-rtk-run-')))
  const path = process.env.PATH
  t.after(async () => {
    process.env.PATH = path
    configureRtk(() => false)
    await fs.rm(root, { recursive: true, force: true })
  })
  await fs.writeFile(join(root, 'rtk'), `#!/bin/sh
case "$1" in
  rewrite) echo 'rtk read input.txt';;
  read) /bin/cat "$2";;
esac\n`, { mode: 0o755 })
  process.env.PATH = root + ':' + path
  configureRtk(() => true)
  const command = 'cat input.txt'
  const tool = managerTerminal(root)
  const run = (report: (command: string) => void) => withFileAccess('rtk-test', 'turn', () =>
    tool.execute('call', { command }, undefined, event => report(event.details.command)), () => 'yolo')
  const commands: string[] = []
  await assert.rejects(run(value => commands.push(value)), /退出码 1/)
  await fs.writeFile(join(root, 'input.txt'), 'fixture text')
  const result = await run(value => commands.push(value))
  assert.match(JSON.stringify(result.content), /fixture text/)
  assert.deepEqual(commands, ['rtk read input.txt', 'rtk read input.txt'])
  await assert.rejects(run(() => { throw new Error('report failed') }), /report failed/)
  assert.ok(!activeTerminalDirectories().includes(root))
})

test('RTK installs and updates through Homebrew independently of the saved switch', { skip: process.platform === 'win32' }, async t => {
  const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'alpha-rtk-test-')))
  const bin = join(root, 'bin'), cellar = join(root, 'Cellar', 'rtk', 'test')
  await fs.mkdir(bin)
  const npmBin = join(root, 'node_modules', '.bin')
  const otherBin = join(root, 'other', 'bin')
  await fs.mkdir(npmBin, { recursive: true })
  await fs.mkdir(otherBin, { recursive: true })
  await fs.writeFile(join(npmBin, 'rtk'), '#!/bin/sh\necho "rtk 9.9.9"\n', { mode: 0o755 })
  await fs.mkdir(join(otherBin, 'rtk'))
  await fs.mkdir(cellar, { recursive: true })
  const path = process.env.PATH
  process.env.PATH = [npmBin, otherBin, bin].join(':')
  // Hide host installations so neither detection nor an update can reach them.
  const access = fs.access
  const mock = t.mock.method(fs, 'access', (file: string, flags?: number) => {
    if (!file.startsWith(root + '/')) throw new Error('outside fixture')
    return access(file, flags)
  })
  syncBuiltinESMExports()
  t.after(async () => {
    mock.mock.restore(); syncBuiltinESMExports()
    process.env.PATH = path
    await fs.rm(root, { recursive: true, force: true })
  })
  await fs.writeFile(join(cellar, 'rtk'), `#!/bin/sh
case "$1" in
  --version) /bin/cat "${cellar}/version" ;;
  rewrite) echo "rtk $3"; exit 3 ;;
esac\n`, { mode: 0o755 })
  await fs.writeFile(join(bin, 'brew'), `#!/bin/sh
case "$1 $2" in
  'info rtk') echo 'rtk: stable 1.0.0 (bottled)' ;;
  'install rtk') echo 'rtk 1.0.0' > "${cellar}/version"; /bin/ln -s "${cellar}/rtk" "${bin}/rtk" ;;
  'upgrade rtk')
    echo 'rtk 1.1.0' > "${cellar}/version"
    if [ -f "${root}/unlink-rtk" ]; then /bin/rm "${bin}/rtk"; fi
    if [ -f "${root}/fail-cleanup" ]; then
      echo 'package manager cleanup log' >&2
      exit 1
    fi ;;
  *) exit 1 ;;
esac\n`, { mode: 0o755 })
  const db = join(root, 'db')
  let store = new Store(db, [])
  t.after(() => store.close())
  assert.deepEqual(await detectRtk(store.rtkEnabled), { enabled: false })
  await assert.rejects(changeRtk(store, 'enable'), /先安装/)
  const install = changeRtk(store, 'install')
  const reopened = readRtkStatus(store)
  await assert.rejects(changeRtk(store, 'install'), /进行中/)
  assert.deepEqual(await install, { enabled: false, version: '1.0.0', channel: 'Homebrew' })
  assert.deepEqual(await reopened, await install)
  await changeRtk(store, 'enable')
  store.close()
  store = new Store(db, [])
  assert.equal(store.rtkEnabled, true)
  await fs.writeFile(join(otherBin, 'brew'), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
  await fs.writeFile(join(root, 'fail-cleanup'), '')
  assert.deepEqual(await changeRtk(store, 'update'), { enabled: true, version: '1.1.0', channel: 'Homebrew' })
  const updateFailure = { status: 502, message: 'RTK 更新失败，请重试。' }
  for (const previous of ['1.1.0', '1.10.0', '1.1.0+build.2', 'unknown']) {
    await fs.writeFile(join(cellar, 'version'), `rtk ${previous}`)
    await assert.rejects(changeRtk(store, 'update'), updateFailure, previous)
  }
  await fs.writeFile(join(cellar, 'version'), 'rtk 1.1.0-rc.2')
  assert.equal((await changeRtk(store, 'update')).version, '1.1.0')
  // If brew unlinks its binary, a newer RTK from another prefix can appear on PATH.
  const fallback = join(root, 'fallback', 'Cellar', 'rtk', 'test')
  await fs.mkdir(fallback, { recursive: true })
  await fs.writeFile(join(fallback, 'rtk'), '#!/bin/sh\necho "rtk 2.0.0"\n', { mode: 0o755 })
  process.env.PATH += ':' + fallback
  await fs.writeFile(join(root, 'unlink-rtk'), '')
  await assert.rejects(changeRtk(store, 'update'), updateFailure)
  await fs.unlink(join(root, 'unlink-rtk'))
  await fs.symlink(join(cellar, 'rtk'), join(bin, 'rtk'))
  await fs.unlink(join(root, 'fail-cleanup'))
  assert.deepEqual(await rtkCommand('git status'), { shell: `'${bin}/rtk' git status`, display: 'rtk git status' })
  for (const input of ['git status | wc -l', 'git status > out', 'git status && ls', 'rtk git status']) {
    assert.equal(await rtkCommand(input), undefined)
  }
  await fs.writeFile(join(cellar, 'version'), 'unknown')
  const damaged = await readRtkStatus(store)
  assert.equal(damaged.enabled, true)
  assert.ok(damaged.problem)
  assert.equal(damaged.channel, 'Homebrew')
  assert.equal((await changeRtk(store, 'disable')).enabled, false)
  await assert.rejects(changeRtk(store, 'enable'), /版本/)
  assert.equal((await changeRtk(store, 'update')).version, '1.1.0')
  await changeRtk(store, 'enable')
  await fs.unlink(join(bin, 'rtk'))
  await fs.unlink(join(fallback, 'rtk'))
  assert.deepEqual(await readRtkStatus(store), { enabled: true })
  assert.deepEqual(await changeRtk(store, 'disable'), { enabled: false })
  assert.equal(store.rtkEnabled, false)
})
