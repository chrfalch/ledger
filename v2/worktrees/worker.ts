import { execFileSync } from 'node:child_process'
import { lstatSync, mkdirSync, readFileSync, realpathSync, rmdirSync, writeFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { join } from 'node:path'

export type Task = { repo: string; id: string; owner: string; sha: string }
const folder = '.ledger-worktrees'
function check(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new Error(reason)
}
function git(cwd: string, ...args: string[]) {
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
function locate({repo, id, owner, sha}: Task, create: boolean) {
  check(/^[a-z0-9][a-z0-9_-]{0,95}$/.test(id) && owner.trim(), 'invalid task or owner')
  check(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sha), 'full lowercase SHA required')
  repo = realpathSync(repo)
  check(git(repo, 'rev-parse', '--show-toplevel') === repo &&
    git(repo, 'rev-parse', '--absolute-git-dir') === join(repo, '.git') &&
    stat(join(repo, '.git'))?.isDirectory(), 'main repository root required')
  check(git(repo, 'rev-parse', '--verify', sha + '^{commit}') === sha, 'invalid pin')
  check(!git(repo, 'ls-files', '--', folder), 'tracked workspace')
  git(repo, 'check-ignore', '-q', '--', folder + '/')
  const root = join(repo, folder)
  directory(root, create)
  const state = join(root, '.state')
  directory(state, create)
  const identity = { path: join(root, id), machine: hostname(), owner, branch: 'ledger/' + id, sha }
  return { repo, identity, file: join(state, id + '.json'), lock: join(state, id + '.lock') }
}
type Location = ReturnType<typeof locate>
function inspect({repo, identity, file}: Location) {
  const {path, branch, sha} = identity
  check(stat(file)?.isFile(), 'missing or unsafe record')
  const record = JSON.parse(readFileSync(file, 'utf8'))
  check(JSON.stringify(record.identity) === JSON.stringify(identity), 'owner, machine or task drift')
  directory(path, false)
  check(stat(join(path, '.git'))?.isFile() &&
    git(path, 'rev-parse', '--show-toplevel') === path &&
    git(path, 'rev-parse', '--absolute-git-dir') === record.gitDir &&
    git(path, 'rev-parse', '--path-format=absolute', '--git-common-dir') === join(repo, '.git'),
    'checkout drift')
  check(git(path, 'symbolic-ref', 'HEAD') === 'refs/heads/' + branch &&
    git(path, 'rev-parse', 'HEAD') === sha, 'branch or HEAD drift')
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

// Keep all writes inside this callback. A crash leaves a lock for manual inspection.
export async function withWorktree<T>(task: Task, work: (s: ReturnType<typeof status>) => T | Promise<T>) {
  const loc = locate(task, true)
  const {repo, identity, file, lock} = loc
  const {path, branch, sha} = identity
  try { mkdirSync(lock, {mode: 0o700}) }
  catch (cause) { throw new Error('writer lock unavailable', {cause}) }
  try {
    if (!stat(file)) {
      check(!stat(path), 'unmanaged checkout')
      check(!git(repo, 'ls-tree', sha, '--', folder), 'workspace tracked at pin')
      git(repo, 'worktree', 'add', '--no-track', '-b', branch, path, sha)
      const gitDir = git(path, 'rev-parse', '--absolute-git-dir')
      writeFileSync(file, JSON.stringify({identity, gitDir}), {flag: 'wx', mode: 0o600})
    }
    return await work(inspect(loc))
  } finally { rmdirSync(lock) }
}
