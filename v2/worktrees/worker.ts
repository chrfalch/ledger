import { randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { lstatSync, mkdirSync, readFileSync, realpathSync, readdirSync, renameSync, unlinkSync, rmdirSync, writeFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { join } from 'node:path'

export type Task = { repo: string; id: string; owner: string; sha: string; layout?: 'v1' }
export const operatorFolder = '.claude/worktrees'
function check(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new Error(reason)
}
export function git(cwd: string, ...args: string[]) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')))
  return execFileSync('git', ['--no-optional-locks', '--no-replace-objects',
    '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false',
    '-c', 'submodule.recurse=false', ...args], {
    cwd, env, encoding: 'utf8', stdio: 'pipe', maxBuffer: 32 << 20
  }).replace(/\n$/, '')
}
function stat(path: string) { return lstatSync(path, { throwIfNoEntry: false }) }
function directory(path: string, create: boolean) {
  if (create && !stat(path)) {
    try { mkdirSync(path, { mode: 0o700 }) }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e }
  }
  check(stat(path)?.isDirectory(), 'missing or unsafe directory ' + path)
}
export function locate({repo, id, owner, sha, layout}: Task, create: boolean) {
  const folder = layout === 'v1' ? operatorFolder : '.ledger-worktrees'
  check(/^[a-z0-9][a-z0-9_-]{0,95}$/i.test(id) && owner.trim(), 'invalid task or owner')
  check(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sha), 'full lowercase SHA required')
  repo = realpathSync(repo)
  check(git(repo, 'rev-parse', '--show-toplevel') === repo &&
    git(repo, 'rev-parse', '--absolute-git-dir') === join(repo, '.git') &&
    stat(join(repo, '.git'))?.isDirectory(), 'main repository root required')
  check(git(repo, 'rev-parse', '--verify', sha + '^{commit}') === sha, 'invalid pin')
  check(!git(repo, 'ls-files', '--', folder), 'tracked workspace')
  git(repo, 'check-ignore', '-q', '--', folder + '/')
  const root = join(repo, folder)
  if (layout === 'v1') directory(join(repo, '.claude'), create)
  directory(root, create)
  const state = join(root, '.state')
  directory(state, create)
  // Canonical paths and lock names on case-insensitive filesystems. Preserve
  // the original spelling for identity checks, including legacy lowercase IDs.
  const spelling = id
  id = id.toLowerCase()
  const identity = { ...(spelling === id ? {} : { spelling }), path: join(root, id), machine: hostname(), owner, branch: 'ledger/' + id, sha }
  return { repo, folder, identity, file: join(state, id + '.json'), lock: join(state, id + '.lock') }
}
type Location = ReturnType<typeof locate>
export function inspect(loc: Location) { return verify(loc, readRecord(loc), loc.identity.sha) }

function readRecord({file, identity}: Location) {
  check(stat(file)?.isFile(), 'missing or unsafe record')
  const record = JSON.parse(readFileSync(file, 'utf8'))
  check(!record.transferredTo, 'checkout transferred to another writer')
  check(JSON.stringify(record.identity) === JSON.stringify(identity), 'owner, machine or task drift')
  return record as {
    identity: Location['identity']; gitDir?: string; preparing?: boolean; retained?: boolean
    lastApproval?: {digest: string; sha: string; at: string}; transferredTo?: unknown
  }
}

function verify({repo, identity}: Location, record: ReturnType<typeof readRecord>, expectedHead: string) {
  const {path, branch} = identity
  directory(path, false)
  check(stat(join(path, '.git'))?.isFile() &&
    git(path, 'rev-parse', '--show-toplevel') === path &&
    git(path, 'rev-parse', '--absolute-git-dir') === record.gitDir &&
    git(path, 'rev-parse', '--path-format=absolute', '--git-common-dir') === join(repo, '.git'),
    'checkout drift')
  check(git(path, 'symbolic-ref', 'HEAD') === 'refs/heads/' + branch &&
    git(path, 'rev-parse', 'HEAD') === expectedHead, 'branch or HEAD drift')
  const entries = git(repo, 'worktree', 'list', '--porcelain', '-z').split('\0\0')
    .filter(e => e.split('\0').includes('branch refs/heads/' + branch))
  check(entries.length === 1 && entries[0].startsWith('worktree ' + path + '\0'), 'competing checkout')
  const dirty = !!git(path, 'status', '--porcelain=v1', '-z', '-uall', '--ignore-submodules=none')
  return { ...identity, dirty, paths: buildPaths(path) }
}
function buildPaths(path: string) {
  const paths = {
    derivedData: join(path, '.build', 'DerivedData'),
    gradleProjectCache: join(path, '.build', 'gradle'),
    nodeModules: join(path, 'node_modules'),
    pods: join(path, 'ios', 'Pods'),
    temp: join(path, '.build', 'tmp')
  }
  for (const dir of [join(path, '.build'), join(path, 'ios'), ...Object.values(paths)]) {
    if (stat(dir)) directory(dir, false)
  }
  return paths
}
export function status(task: Task) { return inspect(locate(task, false)) }

// Each lock has a unique filename. Concurrent recoverers can only unlink the
// abandoned writer's nonce. A missing or malformed nonce requires inspection.
function acquire({lock, identity}: Location) {
  try { mkdirSync(lock, {mode: 0o700}) }
  catch (cause) { throw new Error('writer lock unavailable', {cause}) }
  const token = randomUUID()
  const file = join(lock, token)
  writeFileSync(file, JSON.stringify({ identity, pid: process.pid }), { flag: 'wx', mode: 0o600 })
  return () => {
    unlinkSync(file)
    rmdirSync(lock)
  }
}

export function interruptedWriter(task: Task) {
  const {lock, identity} = locate(task, false)
  directory(lock, false)
  const names = readdirSync(lock)
  const token = names[0]
  check(names.length === 1 && /^[a-f0-9-]{36}$/.test(token), 'ambiguous writer lock')
  const file = join(lock, token)
  check(stat(file)?.isFile(), 'unsafe writer record')
  const writer = JSON.parse(readFileSync(file, 'utf8'))
  check(JSON.stringify(identity) === JSON.stringify(writer.identity) &&
    Number.isSafeInteger(writer.pid) && writer.pid > 0, 'writer identity drift')
  try { process.kill(writer.pid, 0) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return { ...identity, token, pid: Number(writer.pid) }
    throw error
  }
  throw new Error('writer still running or PID reused')
}

// PID death alone does not establish that detached build or editor processes
// stopped. The owner adapter must independently fence them before confirming.
export function recoverWriter(task: Task, token: string,
  confirmStopped: (writer: ReturnType<typeof interruptedWriter>) => boolean) {
  const {lock} = locate(task, false)
  const writer = interruptedWriter(task)
  check(writer.token === token && confirmStopped(writer) === true, 'writer recovery refused')
  check(interruptedWriter(task).token === token, 'writer changed')
  unlinkSync(join(lock, token))
  rmdirSync(lock)
}

export function publish({file}: Location, record: ReturnType<typeof readRecord>) {
  const temp = file + '.' + randomUUID()
  writeFileSync(temp, JSON.stringify(record), {flag: 'wx', mode: 0o600, flush: true})
  renameSync(temp, file)
}

function prepare(loc: Location) {
  const {repo, identity, file} = loc
  const {path, branch, sha} = identity
  if (!stat(file)) {
    check(!stat(path), 'unmanaged checkout')
    check(!git(repo, 'for-each-ref', '--format=%(refname)', 'refs/heads/' + branch), 'existing branch')
    check(!git(repo, 'ls-tree', sha, '--', loc.folder), 'workspace tracked at pin')
    publish(loc, {identity, preparing: true})
  }
  const record = readRecord(loc)
  if (!record.preparing) return
  if (!stat(path)) {
    if (record.retained) {
      check(git(repo, 'rev-parse', '--verify', 'refs/heads/' + branch) === sha, 'retained branch moved')
      git(repo, 'worktree', 'add', path, branch)
    } else git(repo, 'worktree', 'add', '--no-track', '-b', branch, path, sha)
  }
  // Resume only a complete clean Git checkout. Never reset or remove a
  // partially created checkout, an existing branch, or a user's local edits.
  directory(path, false)
  check(stat(join(path, '.git'))?.isFile(), 'partial checkout')
  const gitDir = git(path, 'rev-parse', '--absolute-git-dir')
  check(!verify(loc, {identity, gitDir}, sha).dirty, 'interrupted checkout is dirty')
  publish(loc, {identity, gitDir, lastApproval: record.lastApproval})
}

type Work<T> = (s: ReturnType<typeof status>) => T | Promise<T>
async function run<T>(task: Task, create: boolean, work: Work<T>) {
  const loc = locate(task, create)
  const release = acquire(loc)
  try {
    if (create) prepare(loc)
    return await work(inspect(loc))
  } finally { release() }
}

export function withWorktree<T>(task: Task, work: Work<T>) { return run(task, true, work) }
export function withExistingWorktree<T>(task: Task, work: Work<T>) { return run(task, false, work) }

// Explicitly accept an exact descendant commit after a writer has stopped.
// A moved branch never silently becomes the new resume point.
export function advancePin(task: Task, newSha: string): Task {
  const loc = locate(task, false)
  const next = {...task, sha: newSha}
  const {identity} = locate(next, false)
  const release = acquire(loc)
  try {
    const record = readRecord(loc)
    verify(loc, record, newSha)
    git(loc.repo, 'merge-base', '--is-ancestor', task.sha, newSha)
    publish(loc, {...record, identity})
    return next
  } finally { release() }
}
