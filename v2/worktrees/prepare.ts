import { randomUUID } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { git, type Task } from './worker.js'

const folder = '.ledger-worktrees'
const rule = '/' + folder + '/'
const shaPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false })

function isIgnored(cwd: string) {
  try {
    git(cwd, 'check-ignore', '-q', '--', folder + '/')
    return true
  } catch (error) {
    if ((error as { status?: number }).status === 1) return false
    throw error
  }
}

export function hasTrackedWorkspace(cwd: string, commit: string) {
  if (!shaPattern.test(commit)) throw Error('Invalid pin')
  return git(cwd, 'ls-tree', '-z', '--name-only', commit)
    .split('\0')
    .some(name => name.toLowerCase() === folder)
}

// Configure repo-local Git excludes for freshly provisioned disposable repos.
// Preserves existing exclude rules and rejects tracked workspace paths or symlinks.
export function ensureLocalWorktreeExclude(repo: string, sha: string) {
  if (!shaPattern.test(sha)) throw Error('Invalid pin')
  if (!stat(repo)?.isDirectory()) throw Error('Unsafe repository path')
  const root = realpathSync(repo)
  const gitDir = join(root, '.git')
  if (git(root, 'rev-parse', '--show-toplevel') !== root ||
      git(root, 'rev-parse', '--absolute-git-dir') !== gitDir ||
      !stat(gitDir)?.isDirectory() ||
      git(root, 'rev-parse', 'HEAD') !== sha)
    throw Error('Unexpected repository state')
  if (git(root, 'ls-files', '--', folder) ||
      git(root, 'ls-files', '--', ':(icase)' + folder) ||
      hasTrackedWorkspace(root, sha))
    throw Error('Tracked workspace path at pin')
  if (stat(join(root, folder))) throw Error('Unsafe workspace path')
  const infoDir = join(gitDir, 'info')
  const infoStat = stat(infoDir)
  if (infoStat) {
    if (!infoStat.isDirectory()) throw Error('Unsafe git info directory')
  } else {
    mkdirSync(infoDir, { mode: 0o700 })
    if (!stat(infoDir)?.isDirectory()) throw Error('Unsafe git info directory')
  }
  const excludePath = join(infoDir, 'exclude')
  let existing: Buffer = Buffer.alloc(0)
  const excludeStat = stat(excludePath)
  if (excludeStat) {
    if (!excludeStat.isFile()) throw Error('Unsafe git exclude file')
    const fd = openSync(excludePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      if (!fstatSync(fd).isFile()) throw Error('Unsafe git exclude file')
      existing = readFileSync(fd)
    } finally {
      closeSync(fd)
    }
  }
  const hasRule = existing.toString('latin1').split(/\r?\n/).includes(rule)
  if (!hasRule || !isIgnored(root)) {
    const separator = existing.length && existing.at(-1) !== 10 ? '\n' : ''
    const next = Buffer.concat([existing, Buffer.from(separator + rule + '\n')])
    const temp = join(infoDir, 'exclude.' + randomUUID())
    try {
      writeFileSync(temp, next, { flag: 'wx', mode: 0o600, flush: true })
      const current = stat(excludePath)
      if (current && !current.isFile()) throw Error('Unsafe git exclude file')
      renameSync(temp, excludePath)
    } catch (error) {
      try { if (stat(temp)) unlinkSync(temp) } catch {}
      throw error
    }
  }
  if (!isIgnored(root)) throw Error('Workspace path is not ignored')
}

// For trusted local lab sources only. The approval comes from outside the task.
export function prepareLocalClone(task: Task, source: string,
  approve: (request: Readonly<Task & { source: string }>) => boolean) {
  const request = Object.freeze({ ...task, source: realpathSync(source) })
  if (approve(request) !== true) throw Error('Local clone not approved')
  const {repo, sha} = request
  if (git(request.source, 'rev-parse', '--show-toplevel') !== request.source ||
      !shaPattern.test(sha) ||
      git(request.source, 'rev-parse', '--verify', sha + '^{commit}') !== sha)
    throw Error('Invalid local repository or pin')
  if (hasTrackedWorkspace(request.source, sha)) throw Error('Tracked workspace path at pin')
  // Never modify a pre-existing destination. Leave interrupted setup for inspection.
  mkdirSync(repo, {mode: 0o700})
  git(repo, 'init', '-q', '-b', 'main', '--object-format=' + (sha.length === 64 ? 'sha256' : 'sha1'))
  git(repo, '-c', 'protocol.allow=never', '-c', 'protocol.file.allow=always',
    'fetch', '--no-tags', '--no-recurse-submodules', '--', request.source, sha)
  git(repo, 'checkout', '--detach', sha)
  if (git(repo, 'rev-parse', 'HEAD') !== sha || git(repo, 'remote')) throw Error('Unexpected clone state')
  ensureLocalWorktreeExclude(repo, sha)
}
