import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants, type BigIntStats } from 'node:fs'
import { lstat, mkdtemp, open, readlink, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { canApplyFileAction, commitScope, discardPaths, discardScope, type GitChange, type GitFileAction, type GitSnapshot } from '../shared/git-changes'
import { HttpError } from './http'
import { gitWrite } from './git-write-command'

const exec = promisify(execFile)
const writing = new Set<string>()
async function git(cwd: string, args: string[], index?: string) {
  try {
    const { stdout } = await exec('git', ['--literal-pathspecs', ...args], {
      cwd, windowsHide: true, timeout: 60000, maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...(index ? { GIT_INDEX_FILE: index } : {}) },
    })
    return stdout.replace(/\r?\n$/, '')
  } catch (error) {
    const failure = error as { stderr?: string; stdout?: string; message: string }
    throw new HttpError(409, (failure.stderr || failure.stdout || failure.message).trim())
  }
}

async function target(cwd: string, branch: string) {
  const data = await git(cwd, ['for-each-ref', '--format=%(refname)%00%(upstream)%00%(upstream:remotename)%00%(upstream:remoteref)', `refs/heads/${branch}`])
  const [, upstream, trackingRemote, dest] = (data.split('\n').find(line => line.startsWith(`refs/heads/${branch}\0`)) || '').split('\0')
  if (trackingRemote && dest) return { remote: trackingRemote, dest, upstream, tracking: true }
  const remotes = (await git(cwd, ['remote'])).split(/\r?\n/).filter(Boolean)
  const remote = remotes.includes('origin') ? 'origin' : remotes.length === 1 ? remotes[0] : ''
  return { remote, dest: `refs/heads/${branch}`, upstream: remote ? `refs/remotes/${remote}/${branch}` : '', tracking: false }
}

async function fetchUpstream(root: string, branch: string) {
  const { tracking, remote, dest, upstream } = await target(root, branch)
  if (remote === '.') return
  if (!tracking || !upstream.startsWith('refs/remotes/')) throw new HttpError(409, '请检查上游分支配置。')
  await gitWrite(root, ['fetch', '--no-write-fetch-head', '--no-tags', '--no-recurse-submodules', '--no-prune', '--refmap=', '--', remote, `+${dest}:${upstream}`])
}

const remoteChecks = new Set<string>()
export function checkRemote(root: string, branch: string) {
  const key = JSON.stringify([root, branch])
  if (remoteChecks.has(key) || writing.has(root)) return
  remoteChecks.add(key)
  // Local polling continues while offline. Throttle retries even after a timeout.
  void fetchUpstream(root, branch).catch(() => {}).finally(() => {
    setTimeout(() => remoteChecks.delete(key), 60_000).unref()
  })
}

type BranchState = Pick<GitSnapshot, 'branch' | 'ahead' | 'behind' | 'detachedHead'> & { pullTarget?: string }
export async function branchState(cwd: string): Promise<BranchState> {
  // Read both counts against Git's local upstream ref, including divergence.
  const header = await git(cwd, ['status', '--porcelain=v2', '--branch', '--ahead-behind', '--untracked-files=no', '--ignore-submodules=all', '--', '.'])
  const branch = /^# branch\.head (.+)$/m.exec(header)?.[1]
  if (branch === '(detached)') return { detachedHead: /^# branch\.oid (\w+)$/m.exec(header)?.[1] }
  if (!branch) return {}
  const counts = /^# branch\.ab \+(\d+) -(\d+)$/m.exec(header)
  if (counts) {
    const ahead = Number(counts[1]), behind = Number(counts[2])
    if (!ahead && behind) return { branch, ahead, behind, pullTarget: await git(cwd, ['rev-parse', '--verify', '@{upstream}^{commit}']) }
    return { branch, ahead, behind }
  }
  if (header.startsWith('# branch.oid (initial)')) return { branch, ahead: 0 }
  const { remote, upstream } = await target(cwd, branch)
  const exists = upstream && (await git(cwd, ['for-each-ref', '--format=%(refname)', upstream])).split(/\r?\n/).includes(upstream)
  const range = exists ? [`${upstream}..HEAD`] : remote ? ['HEAD', '--not', `--remotes=${remote}`] : ['HEAD']
  return { branch, ahead: Number(await git(cwd, ['rev-list', '--count', ...range])) }
}

async function commitFiles(cwd: string, root: string, scope: GitChange[], message: string) {
  const paths = [...new Set(scope.flatMap(file => file.from ? [file.from, file.path] : [file.path]))]
  if (scope[0].group === 'staged') {
    // Build HEAD + reviewed staged paths in a private index. The real index
    // retains both partially staged versions and sibling workspaces' changes.
    const dir = await mkdtemp(join(tmpdir(), 'alpha-index-'))
    const index = join(dir, 'index'), patch = join(dir, 'changes.patch')
    try {
      const branch = await git(cwd, ['symbolic-ref', 'HEAD'])
      const hasHead = (await git(cwd, ['for-each-ref', '--format=%(refname)', branch])).split(/\r?\n/).includes(branch)
      await git(root, ['read-tree', hasHead ? 'HEAD' : '--empty'], index)
      await git(cwd, ['diff', '--cached', '--no-relative', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', '--binary', '--full-index', '--src-prefix=a/', '--dst-prefix=b/', `--output=${patch}`, '--', ...paths])
      await git(root, ['apply', '--cached', '--binary', '--whitespace=nowarn', patch], index)
      await gitWrite(root, ['commit', '-m', message], index)
    } finally { await rm(dir, { recursive: true, force: true }) }
    return
  }
  const untracked = scope.filter(file => file.group === 'untracked').map(file => file.path)
  if (untracked.length) await git(cwd, ['add', '-N', '--', ...untracked])
  try { await gitWrite(cwd, ['commit', '--only', '-m', message, '--', ...paths]) }
  catch (error) {
    if (untracked.length) await git(cwd, ['reset', '-q', '--', ...untracked])
    throw error
  }
}

async function checkFilePaths(cwd: string, scope: GitChange[]) {
  // Refuse directory obstructions before restoring anything. Git can otherwise
  // replace a directory (or a symlink parent) while checking out a tracked file.
  const checkedDirs = new Set<string>()
  const modules = new Set(scope.filter(file => file.submodule).map(file => file.path))
  for (const path of discardPaths(scope)) {
    let at = cwd
    const parts = path.split('/')
    for (const [index, part] of parts.entries()) {
      at = join(at, part)
      if (index < parts.length - 1 && checkedDirs.has(at)) continue
      const info = await lstat(at).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return undefined
        throw new HttpError(409, `无法检查 ${path}（${error.code}）。`)
      })
      if (!info) break
      if (index < parts.length - 1 && info.isDirectory()) checkedDirs.add(at)
      else if (index < parts.length - 1 || (modules.has(path) ? !info.isDirectory() : info.isDirectory())) throw new HttpError(409, `路径类型已变化，请单独处理 ${path}。`)
    }
  }
}

// Capture just the selected working tree entry and the index version Git will restore.
// This runs when opening or confirming the dialog, never during ordinary status polling.
function fileIdentity(info: BigIntStats | undefined) {
  return info && [info.dev, info.ino, info.mode, info.size, info.mtimeNs, info.ctimeNs].join(':')
}

async function discardFileVersion(cwd: string, file: GitChange) {
  const path = join(cwd, file.path)
  const changed = () => new HttpError(409, '文件或暂存版本已变化，请重新确认。')
  function readError(error: NodeJS.ErrnoException): never {
    if (['ENOENT', 'ELOOP', 'ENOTDIR', 'EINVAL'].includes(error.code ?? '')) throw changed()
    throw error
  }
  const stat = () => lstat(path, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined
    return readError(error)
  })
  const info = await stat()
  const initial = fileIdentity(info)
  const hash = createHash('sha256').update(JSON.stringify([cwd, file, initial])).update('\0')
  if (info?.isFile()) {
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(readError)
    try {
      if (fileIdentity(await handle.stat({ bigint: true })) !== initial) throw changed()
      for await (const chunk of handle.createReadStream({ autoClose: false })) hash.update(chunk)
    } finally { await handle.close() }
  } else if (info?.isSymbolicLink()) {
    hash.update(await readlink(path, { encoding: 'buffer' }).catch(readError))
  } else if (info?.isDirectory() && file.submodule) {
    hash.update(await git(path, ['rev-parse', 'HEAD']))
  } else if (info || file.status !== 'D') {
    throw new HttpError(409, '文件状态已变化，请重新选择。')
  }
  const index = await git(cwd, ['ls-files', '--stage', '-z', '--', file.path])
  if (fileIdentity(await stat()) !== initial) throw changed()
  return hash.update('\0').update(index).digest('hex')
}

type Discard = { action: 'discardFile'; file: GitChange; version: string } | { action: 'discard'; scope: GitChange[] }

async function discardFiles(cwd: string, request: Discard) {
  const worktreeOnly = request.action === 'discardFile'
  const scope = worktreeOnly ? [request.file] : request.scope
  await checkFilePaths(cwd, scope)
  if (worktreeOnly && request.version !== await discardFileVersion(cwd, request.file)) {
    throw new HttpError(409, '文件或暂存版本已变化，请重新确认。')
  }
  const modules = new Map(scope.filter(file => file.restoreCommit).map(file => [file.path, file.restoreCommit!]))
  // Move initialized submodules as a normal checkout. Git will reject any
  // switch that would overwrite local edits, including ignored files.
  for (const [path, headCommit] of modules) {
    const commit = worktreeOnly ? await git(cwd, ['rev-parse', `:./${path}`]) : headCommit
    const child = join(cwd, path)
    const initialized = await lstat(join(child, '.git')).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined
      throw error
    })
    if (initialized && await git(child, ['rev-parse', 'HEAD']) !== commit) {
      await gitWrite(child, ['checkout', '--detach', '--no-recurse-submodules', '--no-overwrite-ignore', commit])
    }
  }
  const tracked = discardPaths(scope.filter(file => file.group !== 'untracked'))
  const untracked = scope.filter(file => file.group === 'untracked').map(file => file.path)
  // Restore may change .gitignore, so clean the reviewed paths against the current rules first.
  if (untracked.length) await gitWrite(cwd, ['clean', '-f', '--', ...untracked])
  if (!tracked.length) return
  if (worktreeOnly) {
    await gitWrite(cwd, ['restore', '--worktree', '--no-recurse-submodules', '--', ...tracked])
    return
  }
  const head = await git(cwd, ['rev-parse', '--revs-only', 'HEAD'])
  if (head) await gitWrite(cwd, ['restore', `--source=${head}`, '--staged', '--worktree', '--no-recurse-submodules', '--', ...tracked])
  else await gitWrite(cwd, ['rm', '-f', '--', ...tracked])
}

function reviewedFile(action: GitFileAction, reviewed: unknown, entries: GitChange[]) {
  const file = Array.isArray(reviewed) && reviewed.length === 1
    ? entries.find(item => item.group === reviewed[0]?.group && item.path === reviewed[0]?.path) : undefined
  if (!file || !canApplyFileAction(action, file) || JSON.stringify([file]) !== JSON.stringify(reviewed)) {
    throw new HttpError(409, '文件状态已变化，请重新选择。')
  }
  return file
}

export async function reviewDiscardFile(cwd: string, body: Record<string, unknown>, snapshot: GitSnapshot) {
  if (body.branch !== snapshot.branch || body.detachedHead !== snapshot.detachedHead) {
    throw new HttpError(409, '当前分支已变化，请重新选择。')
  }
  const file = reviewedFile('discardFile', body.scope, snapshot.entries)
  await checkFilePaths(cwd, [file])
  return { ...snapshot, discardVersion: await discardFileVersion(cwd, file) }
}

async function applyFileAction(cwd: string, action: GitFileAction, body: Record<string, unknown>, entries: GitChange[]) {
  const file = reviewedFile(action, body.scope, entries)
  if (action === 'discardFile') {
    if (typeof body.discardVersion !== 'string') throw new HttpError(409, '请重新确认文件版本。')
    return discardFiles(cwd, { action, file, version: body.discardVersion })
  }
  const paths = discardPaths([file])
  // Adding or resetting one side of a file/directory replacement can silently
  // remove the other side from the index, even for a literal pathspec.
  const conflict = '此路径涉及其他文件的改动，请在 Git 中处理。'
  if (action === 'stage') {
    await checkFilePaths(cwd, [file])
    if (await git(cwd, ['ls-files', '--killed', '-z', '--', ...paths])) throw new HttpError(409, conflict)
    await gitWrite(cwd, ['add', '-A', '--', ...paths])
  } else {
    const prefix = await git(cwd, ['rev-parse', '--show-prefix'])
    const reviewedPaths = paths.map(path => prefix + path)
    const staged = await git(cwd, ['diff', '--cached', '--no-renames', '--no-relative', '--name-only', '-z'])
    if (staged.split('\0').some(other => reviewedPaths.some(path => other.startsWith(path + '/') || path.startsWith(other + '/')))) {
      throw new HttpError(409, conflict)
    }
    await gitWrite(cwd, ['reset', '-q', '--', ...paths])
  }
}

async function checkPendingOperation(root: string) {
  const dir = await git(root, ['rev-parse', '--absolute-git-dir'])
  for (const marker of ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD']) {
    try { await lstat(join(dir, marker)) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
      throw error
    }
    throw new HttpError(409, '请先完成当前仓库的合并、拣选或回退操作。')
  }
}

export async function changeRepository(cwd: string, body: Record<string, unknown>, read: () => Promise<GitSnapshot>) {
  const root = await git(cwd, ['rev-parse', '--show-toplevel'])
  if (writing.has(root)) throw new HttpError(409, 'Git 操作进行中。')
  writing.add(root)
  try {
    const state = await read()
    const action = body.action
    const fileAction = action === 'stage' || action === 'unstage' || action === 'discardFile'
    if (state.branch !== body.branch || (!state.branch && (fileAction ? state.detachedHead !== body.detachedHead : action !== 'discard'))) {
      throw new HttpError(409, '当前分支已变化或 HEAD 已分离。')
    }
    if (fileAction) {
      await applyFileAction(cwd, action, body, state.entries)
    } else if (body.action === 'discard') {
      const scope = discardScope(state.entries)
      if (!scope.length || JSON.stringify(scope) !== JSON.stringify(body.scope)) throw new HttpError(409, '丢弃范围已变化，请重新确认。')
      await discardFiles(cwd, { action: 'discard', scope })
    } else if (body.action === 'push' && state.branch) {
      if (!state.ahead || state.ahead !== body.ahead) throw new HttpError(409, '待推送数量已变化，请重新确认。')
      const { remote, dest, tracking } = await target(cwd, state.branch)
      if (!remote) throw new HttpError(409, '请配置 origin 或唯一的推送远端。')
      await gitWrite(cwd, ['-c', `remote.${remote}.mirror=false`, '-c', 'push.followTags=false', 'push', ...(tracking ? [] : ['--set-upstream']), '--', remote, `refs/heads/${state.branch}:${dest}`])
    } else if (body.action === 'pull' && state.branch) {
      if (!state.behind || state.behind !== body.behind) throw new HttpError(409, '待拉取数量已变化，请重新确认。')
      if (state.ahead) throw new HttpError(409, '分支已分叉，无法快进拉取。')
      await fetchUpstream(root, state.branch)
      // Pin the merge to the reviewed commit, including after a same-count force push.
      const current = await branchState(root)
      if (current.branch !== state.branch || current.ahead || current.behind !== body.behind ||
          !current.pullTarget || current.pullTarget !== body.pullTarget) {
        throw new HttpError(409, '待拉取提交已变化，请重新确认。')
      }
      await checkPendingOperation(root)
      // Git checks the index and working tree for overwrites during the fast-forward.
      await gitWrite(root, ['-c', 'submodule.recurse=false', 'merge', '--ff-only', '--no-autostash', '--no-overwrite-ignore', current.pullTarget])
    } else if (body.action === 'commit') {
      const scope = commitScope(state.entries)
      if (!scope.length || JSON.stringify(scope) !== JSON.stringify(body.scope)) throw new HttpError(409, '提交范围已变化，请重新确认。')
      if (typeof body.message !== 'string' || !body.message.trim()) throw new HttpError(400, '请填写提交说明。')
      if (scope.some(file => file.status === 'U')) throw new HttpError(409, '请先解决合并冲突。')
      await checkPendingOperation(root)
      await commitFiles(cwd, root, scope, body.message.trim())
    } else throw new HttpError(400, '未知 Git 操作。')
    return await read()
  } finally { writing.delete(root) }
}
