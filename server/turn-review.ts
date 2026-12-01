import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { open, readdir, realpath } from 'node:fs/promises'
import { join, relative, resolve } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)
const source = /(?:\.(?:[cm]?[jt]sx?|css|scss|sass|less|html?|vue|svelte|astro|pyw?|rb|go|rs|java|kt[s]?|swift|[ch](?:pp|xx|c)?|cs|m[m]?|php|sql|lua|dart|sh|bash|zsh|ps1|bat|cmd|exs?|erl|hrl|clj[s]?|scala|r|jl|zig|sol|proto|graphql|gradle|cmake|ya?ml|toml|jsonc?|xml)|(?:^|\/)(?:Dockerfile|Makefile|CMakeLists\.txt))$/i
const skip = new Set(['.git', 'node_modules', 'dist', 'build', 'target', '.venv', '__pycache__', '.next'])

async function looseFiles(root: string, dir: string, signal: AbortSignal, names: string[]) {
  signal.throwIfAborted()
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory() && !skip.has(entry.name)) await looseFiles(root, path, signal, names)
    if (entry.isFile()) names.push(relative(root, path))
  }
}

export async function codeSnapshot(root: string, signal: AbortSignal) {
  let names: string[]
  try {
    const result = await run('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', '.'], { cwd: root, signal, maxBuffer: 16 * 1024 * 1024 })
    names = result.stdout.split('\0')
  } catch (error) {
    signal.throwIfAborted()
    if (!(error as { stderr?: string }).stderr?.includes('not a git repository') && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    names = []
    await looseFiles(root, root, signal, names)
  }
  const snapshot = new Map<string, string>()
  for (const name of names) {
    if (!source.test(name)) continue
    signal.throwIfAborted()
    const path = resolve(root, name)
    try {
      if (await realpath(path) !== path) continue
      const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW)
      try {
        if (!(await handle.stat()).isFile()) continue
        const hash = createHash('sha256')
        for await (const chunk of handle.createReadStream({ autoClose: false, signal })) hash.update(chunk)
        snapshot.set(name, hash.digest('hex'))
      } finally { await handle.close() }
    } catch (error) {
      if (['ENOENT', 'ENOTDIR', 'ELOOP'].includes((error as NodeJS.ErrnoException).code ?? '')) continue
      throw error
    }
  }
  return snapshot
}

export function changedCode(before: Map<string, string>, after: Map<string, string>) {
  return [...new Set([...before.keys(), ...after.keys()])].filter(name => before.get(name) !== after.get(name))
}
